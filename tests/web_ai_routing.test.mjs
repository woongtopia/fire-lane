/* 합성 사진 근거를 실제 데모 정책·경로 계산·UI에 연결한다.
   모델 정확도나 현장 통행 검증을 대신하지 않는다. */
import assert from "node:assert/strict";
import {readFileSync} from "node:fs";
import {createRequire} from "node:module";
import test from "node:test";
import vm from "node:vm";

globalThis.CONFIG = vm.runInNewContext(
  readFileSync(new URL("../web/config.js",import.meta.url),"utf8")+"\nCONFIG;");
const {S} = await import("../web/js/state.js");
const {widthEdgePolicy,evaluateWidthOverview} = await import("../web/js/demo/vehicle-width.js");
const {demoPassLine} = await import("../web/js/demo/vehicle-width.js");
const routing = await import("../web/js/ui/route.js");
const vehicleWidth = 2.5, required = demoPassLine(vehicleWidth);
const sourceHash = "a".repeat(64);

function observation(roadId,width,{photoId="photo-one",reference=5,...extra}={}){
  const ratio = width/reference;
  return {road_id:roadId,photo_id:photoId,photo_url:`./assets/demo/cctv/${photoId}.jpg`,
    label:photoId,captured_at:"2026-09-23",status:"estimated",width_m:width,
    reference_width_m:reference,ratio,source_sha256:sourceHash,
    source:{sha256:sourceHash,width:200,height:1000},
    method:"connected-road-minimum-v1",measurement_kind:"image_roi_minimum",
    selection_policy:"widest_complete_corridor",mapping_status:"candidate",human_confirmed:false,
    scan:{mask_y_start:10,mask_y_end:89,rows_checked:80,
      roi_points:[{x:0,y:100},{x:200,y:100},{x:200,y:900},{x:0,y:900}]},
    bottleneck:{kind:"row",mask_y:60,mask_y_other:null,
      reference_line:[{x:0,y:605},{x:200,y:605}],
      free_line:[{x:0,y:605},{x:200*ratio,y:605}],total_px:200,free_px:200*ratio,ratio},
    diagnostics:{branch_rows:0,dead_end_runs:0,far_endpoint_count:1,multiple_complete_paths:false},
    reason:"합성 사진의 조건부 최소폭",...extra};
}
function road(roadId,observations){return {road_id:roadId,status:"ready",observations};}
function photoStore(roads=[],connection="online"){
  let byId = new Map(roads.map(value=>[value.road_id,value])), state=connection;
  const listeners=new Set();
  return {
    get:uid=>({connection:state,road:byId.get(uid)??null,pollExpired:false,running:false}),
    subscribe(listener){listeners.add(listener);return ()=>listeners.delete(listener);},
    publish(next,{connection=state}={}){
      byId=new Map(next.map(value=>[value.road_id,value]));state=connection;
      for(const listener of [...listeners]) listener();
    },
    get listenerCount(){return listeners.size;},
  };
}
const props=(uid="alley",extra={})=>({seg_uid:uid,width_min_m:5,verdict:"clear",length_m:100,...extra});
const evaluate=(observations,extra={})=>widthEdgePolicy(vehicleWidth,{
  photoStore:photoStore([road("alley",observations)]),
})(props(),{meters:100,...extra});
const ids=value=>JSON.parse(value.properties.demo_photo_ids);

// 비용은 실제 거리 × 상태 가중치(초록 1·노랑 2)다. 차단은 가중치 없이 제외한다.
for(const [rawWidth,correctedWidth,margin,verdict,denied,cost] of [
  [2.79,2.49,-.01,"blocked",true,100],[2.8,2.5,0,"needs_cv",false,200],
  [3.1,2.8,.3,"needs_cv",false,200],[3.11,2.81,.31,"clear",false,100],
  [3.3,3,.5,"clear",false,100],
]){
  test(`AI 사진 폭 여유 ${margin}m의 시연 경계와 원본 미확인 상태를 보존한다`,()=>{
    const input=observation("alley",rawWidth),before=structuredClone(input);
    const result=evaluate([input]);
    assert.equal(result.denied,denied);
    assert.equal(result.properties.demo_verdict,verdict);
    assert.equal(result.properties.demo_width_source,"photo");
    assert.equal(result.properties.demo_margin_m,margin);
    assert.equal(result.properties.demo_effective_width_m,input.width_m);
    assert.equal(result.properties.demo_required_width_m,2.8);
    assert.equal(result.properties.demo_corrected_width_m,correctedWidth);
    assert.equal(result.properties.demo_width_deduction_m,.3);
    assert.equal(result.properties.demo_vehicle_width_m,2.5);
    assert.equal(result.cost,cost);
    assert.deepEqual(ids(result),[input.photo_id]);
    assert.deepEqual(input,before,"사진 근거에 사람 확인이나 통행 판정을 써 넣지 않는다");
  });
}

test("0.3m 차감은 사진 수·재계산 횟수와 무관하게 한 번만 적용하고 음수도 보존한다",()=>{
  const photographs=[observation("alley",2.8),observation("alley",3.1,{photoId:"other"})];
  const store=photoStore([road("alley",photographs)]),original=structuredClone(photographs);
  const policy=widthEdgePolicy(2.5,{photoStore:store});
  let input=props();
  for(let count=0;count<3;count++){
    const result=policy(input,{meters:100});
    assert.equal(result.properties.demo_effective_width_m,2.8);
    assert.equal(result.properties.demo_corrected_width_m,2.5);
    assert.equal(result.properties.demo_width_deduction_m,.3);
    assert.equal(result.properties.demo_margin_m,0);
    assert.equal(result.properties.demo_verdict,"needs_cv");
    input={...input,...result.properties};
  }
  assert.deepEqual(photographs,original);
  const negative=evaluate([observation("alley",.1)]);
  assert.equal(negative.properties.demo_effective_width_m,.1);
  assert.equal(negative.properties.demo_corrected_width_m,-.2);
  assert.equal(negative.properties.demo_margin_m,-2.7);
  assert.equal(negative.denied,true);
});

test("산출하지 못한 폭은 차감 후에도 null이며 기본 GIS와 데모는 같은 0.3m 단회 차감 통과선을 쓴다",async()=>{
  const {passLine}=await import("../web/js/ui/vehicle.js");
  assert.equal(passLine(2.5),2.8,"기본 GIS도 같은 단회 차감 통과선을 표시한다");
  assert.equal(demoPassLine(2.5),2.8);
  const missing=evaluate([observation("alley",null,{status:"failed",reason:"합성 실패"})]);
  for(const key of ["demo_effective_width_m","demo_corrected_width_m","demo_width_deduction_m","demo_margin_m"])
    assert.equal(missing.properties[key],null,key);
  assert.equal(missing.cost,null);
  assert.equal(missing.properties.demo_verdict,"unknown");
  const noVehicle=widthEdgePolicy(null)(props(),{meters:100});
  assert.equal(noVehicle.properties.demo_vehicle_width_m,null);
  assert.equal(noVehicle.properties.demo_required_width_m,null);
  assert.equal(noVehicle.properties.demo_margin_m,null);
});

test("두 방향 사진 중 하나의 폭 부족이 넓은 사진이나 허용 가정에 가려지지 않는다",()=>{
  const photographs=[observation("alley",required+.8,{photoId:"north"}),
    observation("alley",required-.2,{photoId:"south"})];
  const result=evaluate(photographs,{opened:true});
  assert.equal(result.denied,true);
  assert.equal(result.properties.demo_verdict,"blocked");
  assert.equal(result.properties.demo_effective_width_m,required-.2);
  assert.deepEqual(new Set(ids(result)),new Set(["north","south"]));
});

for(const [status,reason] of [
  ["pending","분석 대기 · 새로고침으로 시작"],["analyzing","분석 중"],
  ["failed","분석 실패"],["unavailable","산출 불가"],
]){
  test(`충분한 사진 하나와 ${status} 사진은 통과색으로 확정하지 않는다`,()=>{
    const result=evaluate([observation("alley",required+.8),
      observation("alley",null,{photoId:"other",status,reason:"합성 미산출 상태"})]);
    assert.equal(result.denied,false);
    assert.equal(result.cost,null);
    assert.equal(result.properties.demo_verdict,"unknown");
    assert.equal(result.properties.demo_width_source,"photo","유효한 일부 사진의 근거는 남긴다");
    assert.equal(result.properties.demo_ai_complete,false);
    assert.equal(result.properties.demo_photo_count,1);
    assert.equal(result.properties.demo_photo_total,2);
    assert.equal(result.properties.demo_reason,
      `연결 사진 2장 중 1장 ${reason} · 미확인 구간은 예상 경로에서 제외`);
  });
}

test("혼합 사진 상태는 실패 수와 분석 지연을 구분하고 부분 성공의 여유·미확인 판정을 보존한다",()=>{
  const photographs=[
    observation("alley",required+.8),
    observation("alley",null,{photoId:"analyzing",status:"analyzing"}),
    observation("alley",null,{photoId:"pending",status:"pending"}),
    observation("alley",null,{photoId:"failed",status:"failed"}),
    observation("alley",null,{photoId:"unavailable-one",status:"unavailable"}),
    observation("alley",null,{photoId:"unavailable-two",status:"unavailable"}),
    observation("alley",required+.9,{photoId:"invalid",source_sha256:"b".repeat(64)}),
  ];
  const before=structuredClone(photographs),store=photoStore([road("alley",photographs)]);
  for(const pollExpired of [false,true]){
    const result=widthEdgePolicy(vehicleWidth,{
      photoStore:{get:uid=>({...store.get(uid),pollExpired})},
    })(props(),{meters:100});
    assert.equal(result.properties.demo_reason,
      `연결 사진 7장 중 1장 ${pollExpired ? "분석 지연" : "분석 중"} · 1장 분석 대기 · 새로고침으로 시작 · 1장 분석 실패 · 2장 산출 불가 · 1장 근거 불일치 · 재분석 필요 · 미확인 구간은 예상 경로에서 제외`);
    assert.equal(result.denied,false);
    assert.equal(result.cost,null);
    assert.equal(result.properties.demo_verdict,"unknown");
    assert.equal(result.properties.demo_margin_m,.8);
    assert.equal(result.properties.demo_photo_count,1);
    assert.equal(result.properties.demo_photo_total,7);
    assert.deepEqual(ids(result),["photo-one"]);
    assert.deepEqual(photographs,before);
  }
});

test("등록 도로에 사진 관측이 없으면 0장 실패로 표시하지 않고 미확인 근거를 설명한다",()=>{
  const result=evaluate([]);
  assert.equal(result.properties.demo_reason,
    "연결 사진 없음 · 분석 근거 미확인 · 미확인 구간은 예상 경로에서 제외");
  assert.equal(result.denied,false);
  assert.equal(result.cost,null);
  assert.equal(result.properties.demo_verdict,"unknown");
  assert.equal(result.properties.demo_photo_count,0);
  assert.equal(result.properties.demo_photo_total,0);
});

test("산출 실패 사진이 있어도 유효한 다른 사진의 폭 부족 후보는 보존한다",()=>{
  const result=evaluate([observation("alley",required-.2),
    observation("alley",null,{photoId:"other",status:"failed"})]);
  assert.equal(result.denied,true);
  assert.equal(result.properties.demo_verdict,"blocked");
  assert.equal(result.properties.demo_width_source,"photo");
});

test("사진 ID·해시·기준 폭·최소폭 방식과 기하 근거가 어긋나면 GIS 통과값으로 대체하지 않는다",()=>{
  const corruptions=[
    {road_id:"different-road"},{source_sha256:"b".repeat(64)},
    {reference_width_m:4.7},{method:"representative-line-v1"},
    {measurement_kind:"representative_line"},{width_m:0},{width_m:"3.8"},
    {scan:{mask_y_start:10,mask_y_end:89,rows_checked:1,roi_points:[]}},
    {bottleneck:{kind:"row",mask_y:60,free_px:100,total_px:0}},
  ];
  for(const corruption of corruptions){
    const result=evaluate([observation("alley",required+.8,corruption)]);
    assert.equal(result.denied,false,JSON.stringify(corruption));
    assert.equal(result.cost,null,JSON.stringify(corruption));
    assert.equal(result.properties.demo_verdict,"unknown");
    assert.equal(result.properties.demo_width_source,"photo_unavailable");
    assert.equal(result.properties.demo_reason,
      "연결 사진 1장 중 1장 근거 불일치 · 재분석 필요 · 미확인 구간은 예상 경로에서 제외");
  }
});

test("서버 준비 전·연결 실패는 모든 도로를 미확인으로 남긴다",()=>{
  for(const connection of ["idle","connecting","unavailable"]){
    const store=photoStore([],connection);
    const result=widthEdgePolicy(vehicleWidth,{photoStore:store})(props(),{meters:100});
    assert.equal(result.denied,false);
    assert.equal(result.cost,null);
    assert.equal(result.properties.demo_verdict,"unknown");
    assert.equal(result.properties.demo_width_source,"photo_unavailable");
  }
});

test("온라인 미등록 도로는 기존 GIS 비교를 사용하고 AI 옵션 없는 호출은 그대로 동작한다",()=>{
  const store=photoStore();
  for(const p of [props(),props("other",{verdict:"unknown"}),props("no-width",{width_min_m:null})]){
    const prior=widthEdgePolicy(vehicleWidth)(p,{meters:100});
    const result=widthEdgePolicy(vehicleWidth,{photoStore:store})(p,{meters:100});
    assert.equal(result.denied,prior.denied);
    assert.equal(result.cost,prior.cost);
    assert.equal(result.properties.demo_verdict,prior.properties.demo_verdict);
    assert.equal(result.properties.demo_width_source,"gis");
    assert.equal(result.properties.demo_margin_m,prior.properties.demo_margin_m);
  }
});

test("전체 지도 집계도 사진 기반 결과를 사용하고 GIS 정본을 수정하지 않는다",()=>{
  const features=[line("alley",[point(0),point(100)],100),line("other",[point(100),point(200)],100)];
  const before=structuredClone(features);
  const store=photoStore([road("alley",[observation("alley",required-.2)])]);
  const result=evaluateWidthOverview(features,vehicleWidth,{photoStore:store});
  assert.equal(result.evaluatedFeatures[0].properties.demo_verdict,"blocked");
  assert.equal(result.evaluatedFeatures[0].properties.demo_width_source,"photo");
  assert.equal(result.evaluatedFeatures[1].properties.demo_width_source,"gis");
  assert.equal(result.displayVerdicts.blocked,1);
  assert.equal(result.displayVerdicts.clear,1);
  assert.deepEqual(features,before);
});

const latitude=35.151,longitude=126.92,mx=111320*Math.cos(latitude*Math.PI/180);
function point(x,y=0){return [longitude+x/mx,latitude+y/111320];}
function line(uid,coordinates,length,extra={}){
  return {type:"Feature",geometry:{type:"LineString",coordinates},
    properties:{...props(uid),road_name:uid,length_m:length,...extra}};
}
function graphFixture(){
  const features=[line("direct",[point(0),point(100)],100),
    line("detour",[point(0),point(50,50),point(100)],Math.sqrt(20000))];
  const costs={direct:{passable:1,cost:100},detour:{passable:1,cost:200}};
  S.DATA={segRaw:features};
  return {features,costs,from:{c:point(0),roadC:point(0)},to:{c:point(100),roadC:point(100)}};
}
function simpleMap(){
  const sources=new Map(),layers=new Map(),events=new Map(),frames=[];
  const noop=()=>{};
  const map={
    addSource:(id,value)=>sources.set(id,{data:value.data,setData(fc){this.data=fc;}}),
    getSource:id=>sources.get(id),addLayer:value=>layers.set(value.id,structuredClone(value)),
    getLayer:id=>layers.get(id),getStyle:()=>({layers:[...layers.values()]}),moveLayer:noop,
    getPaintProperty:(id,key)=>layers.get(id)?.paint?.[key],
    setPaintProperty:(id,key,value)=>{(layers.get(id).paint||={})[key]=value;},
    getLayoutProperty:(id,key)=>layers.get(id)?.layout?.[key],
    setLayoutProperty:(id,key,value)=>{(layers.get(id).layout||={})[key]=value;},
    getCenter:()=>point(50),getZoom:()=>17,getPitch:()=>0,getBearing:()=>0,
    fitBounds:(bounds,options)=>frames.push({bounds,options}),
    on(event,layerOrCallback,callback){
      const name=callback?`${event}:${layerOrCallback}`:event;
      if(!events.has(name))events.set(name,new Set());
      events.get(name).add(callback||layerOrCallback);
    },
    off(event,callback){events.get(event)?.delete(callback);},
    fire(event,payload){for(const listener of [...(events.get(event)||[])])listener(payload);},
  };
  return {map,sources,layers,frames};
}

test("실제 경로 계산은 AI 폭 부족 직선을 우회하며 거리 기준 경로와 기본 GIS 경로는 유지한다",()=>{
  const {features,costs,from,to}=graphFixture(),before=structuredClone({features,costs});
  S.map=simpleMap().map;routing.initRoute(costs);
  const store=photoStore([road("direct",[observation("direct",required-.2)])]);
  const result=routing.computeRouteComparison(from,to,null,{edgePolicy:widthEdgePolicy(vehicleWidth,{photoStore:store})});
  assert.equal(result.vehicle.ok,true);
  assert.deepEqual(result.vehicle.features.map(f=>f.properties.seg_uid),["detour"]);
  assert.deepEqual(result.baseline.features.map(f=>f.properties.seg_uid),["direct"]);
  assert.equal(result.baseline.features[0].properties.demo_width_source,"photo");
  assert.equal(result.baseline.features[0].properties.verdict,"clear");
  assert.equal(result.baseline.features[0].properties.width_min_m,5);
  assert.equal(result.vehicle.costMode,"vehicle-width-demo");
  assert.equal(result.vehicle.costFromLedger,false);
  assert.deepEqual({features,costs},before);
  assert.deepEqual(routing.computeRouteComparison(from,to).vehicle.features.map(f=>f.properties.seg_uid),["direct"]);
});

test("AI 연결 실패로 차량 경로를 산출하지 못해도 거리 기준 경로는 남는다",()=>{
  const {costs,from,to}=graphFixture();S.map=simpleMap().map;routing.initRoute(costs);
  const result=routing.computeRouteComparison(from,to,null,{
    edgePolicy:widthEdgePolicy(vehicleWidth,{photoStore:photoStore([],"unavailable")}),
  });
  assert.equal(result.baseline.ok,true);
  assert.equal(result.vehicle.ok,false);
  assert.deepEqual(result.vehicle.features,[]);
  assert.equal(result.baseline.excludedMeters,0,"미확인을 폭 부족 거리로 집계하지 않는다");
});
async function setupController(t,{store=photoStore(),aiWidths=true,autoStart=false,demoEndpoints=false}={}){
  const {JSDOM}=createRequire(import.meta.url)("jsdom");
  const dom=new JSDOM('<!doctype html><body><div id="map"></div><div id="veh"><div class="veh-pick"></div></div><div id="tip"></div><div id="controls"></div><nav class="demo-stage-controls"><button data-demo-stage="overview">전체 도로</button><button data-demo-stage="routes">경로 비교</button></nav></body>',{url:"http://127.0.0.1:8000/demo.html"});
  const previous={document:globalThis.document,location:globalThis.location};
  globalThis.document=dom.window.document;globalThis.location=dom.window.location;
  const rig=simpleMap();S.map=rig.map;S.VIEW={};
  S.vehicle={id:"test-truck",label:"합성 시험 차량",width:vehicleWidth};
  let fixture=graphFixture();
  const {DETOUR_DEMO}=await import("../web/js/demo/route-comparison.js");
  if(demoEndpoints){
    const start=DETOUR_DEMO.from.c,end=DETOUR_DEMO.to.c;
    const first=[start[0]+(end[0]-start[0])/3,start[1]+(end[1]-start[1])/3+.002];
    const second=[start[0]+(end[0]-start[0])*2/3,start[1]+(end[1]-start[1])*2/3+.002];
    const uid=DETOUR_DEMO.blockedUids[0],opened=DETOUR_DEMO.openedUids;
    fixture={features:[line(uid,[start,end],100),line(opened[0],[start,first],70),
      line(opened[1],[first,second],70),line(opened[2],[second,end],70)],
      costs:{[uid]:{passable:1,cost:100},...Object.fromEntries(opened.map(id=>[id,{passable:1,cost:70}]))},
      from:{c:start,roadC:start},to:{c:end,roadC:end}};
    S.DATA={segRaw:fixture.features};
  }
  routing.initRoute(fixture.costs);
  let places={from:fixture.from,to:fixture.to},view,lastRoute;
  const refreshes=[];
  const context={
    refresh(options){
      refreshes.push(options);lastRoute=view.compute(places);
      dom.window.document.querySelector("#controls").innerHTML=view.controlsHTML();
    },
    setPoints(from,to){places={from,to};context.refresh();},
  };
  const {createDemoRouteView}=await import("../web/js/demo/controller.js");
  view=createDemoRouteView(context,{widthDemo:true,aiWidths,roadWidthStore:store,autoStart});
  view.start();
  dom.window.document.querySelector("#controls").innerHTML=view.controlsHTML();
  t.after(()=>{
    rig.map.fire("remove");dom.window.close();
    globalThis.document=previous.document;globalThis.location=previous.location;
  });
  return {...rig,...fixture,view,store,refreshes,w:dom.window,
    find:selector=>dom.window.document.querySelector(selector),
    route:()=>lastRoute,
    featureIds:source=>(rig.sources.get(source)?.data?.features||[]).map(f=>f.properties.seg_uid)};
}

test("AI 체크는 처음부터 켜지고 사진 갱신이 화면 이동 없이 현재 경로를 다시 계산한다",async t=>{
  const store=photoStore([road("direct",[observation("direct",required-.2)])]);
  const ui=await setupController(t,{store});
  assert.equal(ui.find("#demo-ai-widths")?.checked,true);
  const overview=ui.sources.get("demo-overview").data.features;
  assert.equal(overview.find(f=>f.properties.seg_uid==="direct").properties.demo_width_source,"photo");
  ui.view.handleAction("routes");
  assert.deepEqual(ui.featureIds("compare-vehicle"),["detour"]);
  assert.deepEqual(ui.featureIds("compare-baseline"),["direct"]);
  const framesBefore=ui.frames.length;
  store.publish([road("direct",[observation("direct",required+.8)])]);
  assert.deepEqual(ui.refreshes.at(-1),{frame:false});
  assert.deepEqual(ui.featureIds("compare-vehicle"),["direct"]);
  assert.equal(ui.frames.length,framesBefore);
  store.publish([], {connection:"unavailable"});
  assert.deepEqual(ui.featureIds("compare-vehicle"),[]);
  assert.deepEqual(ui.featureIds("compare-baseline"),["direct"]);
});

test("저장된 분석 결과도 같은 폭 조건으로 경로를 계산하고 저장 시각과 출처를 표시한다",async t=>{
  const live=photoStore([road("direct",[observation("direct",required-.2)])]);
  const store={...live,get:uid=>({...live.get(uid),source:"snapshot",snapshotCapturedAt:"2026-09-29T04:50:48Z"})};
  const ui=await setupController(t,{store});
  assert.match(ui.find(".demo-ai-status").textContent,/저장된 AI 분석 결과.*2026.*실시간 분석 아님/);
  ui.view.handleAction("routes");
  assert.deepEqual(ui.featureIds("compare-vehicle"),["detour"]);
  ui.find("#demo-width-value").value="2";
  ui.find("#demo-width-value").dispatchEvent(new ui.w.Event("input",{bubbles:true}));
  // 2.6m 사진은 0.3m 단회 차감 후 2m 차량에 여유 0.3m 노랑이다. 노랑 100m×2 보다 초록 141m 우회가 점수가 낮다.
  assert.deepEqual(ui.featureIds("compare-vehicle"),["detour"]);
  ui.find("#demo-width-value").value="1.5";
  ui.find("#demo-width-value").dispatchEvent(new ui.w.Event("input",{bubbles:true}));
  assert.deepEqual(ui.featureIds("compare-vehicle"),["direct"],"여유가 0.3m 를 넘어 초록이 되면 직선이 복귀한다");
  assert.match(ui.find(".demo-ai-status").textContent,/저장된 AI 분석 결과/);
});

test("AI 선택 해제는 GIS 비교로 바꾸고 다시 켜면 같은 사진 근거를 적용한다",async t=>{
  const store=photoStore([road("direct",[observation("direct",required-.2)])]);
  const ui=await setupController(t,{store});
  ui.view.handleAction("routes");
  assert.deepEqual(ui.featureIds("compare-vehicle"),["detour"]);
  ui.find("#demo-ai-widths").click();
  assert.equal(ui.find("#demo-ai-widths").checked,false);
  assert.deepEqual(ui.featureIds("compare-vehicle"),["direct"]);
  assert.equal(ui.sources.get("compare-vehicle").data.features[0].properties.demo_width_source,"gis");
  ui.find("#demo-ai-widths").click();
  assert.deepEqual(ui.featureIds("compare-vehicle"),["detour"]);
});

test("새 AI 모드의 기본 출발·도착 시연에는 고정 서쪽 차단 가정이 남지 않는다",async t=>{
  const ui=await setupController(t,{autoStart:true,demoEndpoints:true});
  ui.view.handleAction("routes");
  const direct=ui.features[0].properties.seg_uid;
  assert.deepEqual(ui.featureIds("compare-vehicle"),[direct]);
  ui.find("#demo-ai-widths").click();
  assert.deepEqual(ui.featureIds("compare-vehicle"),[direct],"AI를 꺼도 GIS만 비교하고 옛 차단 가정을 되살리지 않는다");
  assert.doesNotMatch(ui.view.controlsHTML(),/서쪽 차단/);
});

test("AI 연결을 사용하지 않는 폭 데모는 GIS로 비교하고 예시 재선택에도 고정 차단을 넣지 않는다",async t=>{
  const {DETOUR_DEMO}=await import("../web/js/demo/route-comparison.js");
  const direct=DETOUR_DEMO.blockedUids[0];
  const store=photoStore([road(direct,[observation(direct,required-.2)])]);
  const ui=await setupController(t,{store,aiWidths:false,autoStart:true,demoEndpoints:true});
  assert.equal(ui.find("#demo-ai-widths"),null);
  assert.equal(store.listenerCount,0,"AI를 연결하지 않은 폭 시연은 사진 상태를 구독하지 않는다");
  for(const action of ["routes","demo"]){
    ui.view.handleAction(action);
    assert.deepEqual(ui.featureIds("compare-vehicle"),[direct],"GIS 폭이 충분하면 서쪽 최단 경로를 유지한다");
    assert.deepEqual(ui.featureIds("compare-baseline"),[direct]);
    const p=ui.sources.get("compare-baseline").data.features[0].properties;
    assert.equal(p.demo_verdict,"clear","사용하지 않는 AI 사진의 폭 부족도 적용하지 않는다");
    assert.equal(p.demo_width_source,"gis");
    assert.equal(p.demo_ai_enabled,false);
    assert.doesNotMatch(ui.view.controlsHTML(),/서쪽 차단|CCTV 판정 가정|demo-off/);
    assert.ok(ui.sources.get("compare-points").data.features.every(f=>!/통행 불가 가정/.test(f.properties.label)));
  }
});

test("지도 해제 후 사진 알림은 폐기한 데모를 다시 그리지 않는다",async t=>{
  const store=photoStore();
  const ui=await setupController(t,{store});
  assert.ok(store.listenerCount>0);
  ui.map.fire("remove");
  assert.equal(store.listenerCount,0);
  const refreshCount=ui.refreshes.length;
  store.publish([road("direct",[observation("direct",required-.2)])]);
  assert.equal(ui.refreshes.length,refreshCount);
});
function hoverRoad(ui,source,layer,uid){
  const feature=ui.sources.get(source).data.features.find(f=>f.properties.seg_uid===uid);
  assert.ok(feature,`${source}에 ${uid}가 표시돼 있어야 한다`);
  ui.map.fire(`mousemove:${layer}`,{features:[feature],point:{x:30,y:30}});
  const tip=ui.find("#tip");
  assert.equal(tip.style.display,"block");
  return tip;
}
const tipValue=(tip,label)=>[...tip.querySelectorAll("dt")]
  .find(term=>term.textContent===label)?.nextElementSibling?.textContent;

test("전체 지도와 경로의 열린 정보창은 AI 갱신 후에도 유지되고 새 사진 폭·근거를 표시한다",async t=>{
  const store=photoStore([road("direct",[observation("direct",required+.8,{photoId:"north"})])]);
  const ui=await setupController(t,{store});
  let tip=hoverRoad(ui,"demo-overview","demo-overview-line","direct");
  assert.equal(tipValue(tip,"비교 근거 사진 폭"),(required+.8).toFixed(2)+" m");
  assert.equal(tipValue(tip,"사진 방향"),"north");
  assert.equal(tipValue(tip,"단회 차감"),"0.30 m");
  assert.equal(tipValue(tip,"차감 후 비교 폭"),"3.30 m");
  assert.equal(tipValue(tip,"차량 전폭"),"2.500 m");
  assert.equal(tipValue(tip,"차량 통과선"),"2.800 m");
  assert.match(ui.find(".demo-width-basis").textContent,/0\.30 m 단회 차감.*2\.800 m/);
  assert.doesNotMatch(ui.find(".demo-width-basis").textContent,/가산|0\.50/);
  store.publish([road("direct",[observation("direct",required+.6,{photoId:"south"})])]);
  assert.equal(tip.style.display,"block","전체 지도 정보창을 닫지 않는다");
  assert.equal(tipValue(tip,"비교 근거 사진 폭"),(required+.6).toFixed(2)+" m");
  assert.equal(tipValue(tip,"사진 방향"),"south");

  ui.view.handleAction("routes");
  tip=hoverRoad(ui,"compare-verdicts","compare-verdicts-line","direct");
  store.publish([road("direct",[observation("direct",required-.2,{photoId:"updated"})])]);
  assert.equal(tip.style.display,"block","거리 기준 경로에 남은 도로의 정보창을 유지한다");
  assert.equal(tipValue(tip,"비교 근거 사진 폭"),(required-.2).toFixed(2)+" m");
  assert.equal(tipValue(tip,"사진 방향"),"updated");
  assert.equal(tipValue(tip,"차감 후 비교 폭"),"2.30 m");
  assert.equal(tipValue(tip,"잔여 여유"),"−0.20 m");
  assert.match(tip.textContent,/폭 부족/);
  assert.deepEqual(ui.featureIds("compare-vehicle"),["detour"]);
});

test("AI 갱신으로 두 표시 경로에서 사라진 도로의 열린 정보창은 닫는다",async t=>{
  const store=photoStore([road("direct",[observation("direct",required-.2)])]);
  const ui=await setupController(t,{store});
  ui.view.handleAction("routes");
  const tip=hoverRoad(ui,"compare-verdicts","compare-verdicts-line","detour");
  store.publish([road("direct",[observation("direct",required+.8)])]);
  assert.deepEqual(ui.featureIds("compare-baseline"),["direct"]);
  assert.deepEqual(ui.featureIds("compare-vehicle"),["direct"]);
  assert.equal(tip.style.display,"none");
});
