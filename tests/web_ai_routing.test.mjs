/* 합성 사진 근거와 발행된 저장 결과를 실제 정책·경로 계산·UI에 연결한다.
   모델 정확도나 현장 통행 검증을 대신하지 않는다. */
import assert from "node:assert/strict";
import {readFileSync} from "node:fs";
import test from "node:test";
import vm from "node:vm";

globalThis.CONFIG = vm.runInNewContext(
  readFileSync(new URL("../web/config.js",import.meta.url),"utf8")+"\nCONFIG;");
const {S} = await import("../web/js/state.js");
const {widthEdgePolicy,evaluateWidthOverview} = await import("../web/js/road-assessment/width-policy.js");
const {demoPassLine} = await import("../web/js/road-assessment/width-policy.js");
const {createRoadWidths,photoWidthObservations} = await import("../web/js/demo/road-widths.js");
const {createSharedPhotoWidths} = await import("../web/js/demo/shared-photo-widths.js");
const {createCaptureResults} = await import("../web/js/ui/capture-results.js");
const {ANALYSIS_DEFAULTS} = await import("../web/js/api-client.js");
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

test("산출하지 못한 폭은 차감 후에도 null이며 기본 GIS는 0.3m 단회 차감 통과선을 쓴다",async()=>{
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

test("분석 API가 없는 정적 서버(404)는 도면 폭으로 비교하고 서버 장애는 미확인으로 남긴다",async()=>{
  // DECISIONS §439. 5500 Live Server처럼 조회 주소가 없을 때만 도면 폭으로 넘긴다.
  const evaluateWith=async fetchImpl=>{
    const store=createRoadWidths({fetchImpl});
    await store.start();
    const result=widthEdgePolicy(vehicleWidth,{photoStore:store})(props(),{meters:100});
    store.stop();
    return result;
  };
  const missing=await evaluateWith(async()=>({ok:false,status:404}));
  assert.equal(missing.denied,false);
  assert.equal(missing.cost,100);
  assert.equal(missing.properties.demo_verdict,"clear");
  assert.equal(missing.properties.demo_width_source,"gis");
  for(const fetchImpl of [async()=>({ok:false,status:500}),async()=>{throw new Error("network");},
    async()=>({ok:true,json:async()=>({schema:"other",roads:[]})})]){
    const failed=await evaluateWith(fetchImpl);
    assert.equal(failed.cost,null);
    assert.equal(failed.properties.demo_verdict,"unknown");
    assert.equal(failed.properties.demo_width_source,"photo_unavailable");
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

async function publishedPhotoFixture(t){
  const readJSON=path=>JSON.parse(readFileSync(new URL(path,import.meta.url),"utf8"));
  const snapshot=readJSON("../web/demo-road-widths.json");
  const features=readJSON("../web/data/segments.geojson").features;
  const costs=readJSON("../web/data/route_vehicle.json");
  const snapshotUrl="./demo-road-widths.json";
  // 정적 배포의 API 404 → 저장 결과 로딩도 실제 store 검증을 통과시킨다.
  const store=createRoadWidths({snapshotUrl,fetchImpl:async url=>url===snapshotUrl
    ? {ok:true,json:async()=>snapshot} : {ok:false,status:404}});
  t.after(()=>store.stop());
  await store.start();
  assert.equal(store.get("").source,"snapshot");
  assert.equal(store.get("").connection,"online");
  return {snapshot,features,costs,store};
}

test("발행된 사진 기준 폭은 현재 도로 폭과 일치하고 산출 실패를 성공 근거로 바꾸지 않는다",async t=>{
  const {snapshot,features,store}=await publishedPhotoFixture(t);
  const byId=new Map(features.map(feature=>[feature.properties.seg_uid,feature.properties]));
  for(const item of snapshot.roads){
    const properties=byId.get(item.road_id);
    assert.ok(properties,`${item.road_id}의 현재 도로가 있어야 한다`);
    for(const photo of item.observations)
      assert.equal(photo.reference_width_m,properties.width_min_m,
        `${photo.photo_id}의 분석 기준 폭이 현재 도로 폭과 다르면 재분석해야 한다`);
    const result=photoWidthObservations(item.road_id,properties.width_min_m,store);
    const estimated=item.observations.filter(photo=>photo.status==="estimated");
    assert.equal(result.observations.length,estimated.length,`${item.road_id}: ${result.reason}`);
    assert.equal(result.kind,estimated.length===item.observations.length ? "complete" : "incomplete");
  }
  const photos=snapshot.roads.flatMap(item=>item.observations);
  for(const id of ["photo-4754","photo-4757"]){
    const photo=photos.find(item=>item.photo_id===id);
    assert.equal(photo?.status,"unavailable",`${id}의 기존 미산출 결과를 보존한다`);
    assert.equal(photo.width_m,null);
    assert.ok(photo.reason);
  }
  const targetId="DM-193292-283547-YR44",target=byId.get(targetId);
  assert.equal(target.width_min_m,4.47);
  const result=photoWidthObservations(targetId,target.width_min_m,store);
  assert.equal(result.kind,"complete",result.reason);
  assert.deepEqual(result.observations.map(photo=>photo.photo_id).sort(),["photo-4777","photo-4780"]);
});

test("현재 저장 사진을 켠 대인119 → 쭈꾸미잡스 자동 종점 경로가 두 차량 전폭에서 이어진다",async t=>{
  const {features,costs,store}=await publishedPhotoFixture(t);
  S.DATA={segRaw:features};S.map=simpleMap().map;routing.initRoute(costs);
  const from={c:[126.914765,35.154579]},to={c:[126.926254,35.147614]};
  for(const width of [2.41,2.5]){
    const result=routing.computeRouteChoices(from,to,{edgePolicy:widthEdgePolicy(width,{photoStore:store})});
    for(const name of ["fast","safe"]){
      const route=result[name];
      assert.equal(route.ok,true,`${width}m ${name}: ${route.code} ${route.reason}`);
      assert.ok(route.meters>0);
      assert.equal(route.access[1].selection,"nearest","직접 지정이나 입구 이동 없이 자동 도착점을 쓴다");
      const arrival=route.features.at(-1).properties;
      assert.equal(arrival.seg_uid,"DM-193292-283547-YR44");
      assert.equal(arrival.demo_width_source,"photo");
      assert.equal(arrival.demo_ai_complete,true);
      assert.equal(arrival.demo_photo_count,2);
      assert.equal(arrival.demo_manual_decision,null,"사람의 통행 허용 없이 사진 정책으로 연결한다");
      assert.ok(arrival.demo_margin_m>=0);
    }
  }
});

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

test("#401 공통 서버 미관측 도로도 좁은 도면 구간을 우회하고 유효한 현재 AI 폭이 생기면 그 근거를 우선한다",async t=>{
  const {features,costs,from,to}=graphFixture();
  features[0].properties.width_min_m=2.7;
  const before=structuredClone(features);
  const profile={id:ANALYSIS_DEFAULTS.vehicleProfileId,name:"합성 시험 차량",input_width_m:vehicleWidth};
  const missing=roadId=>({road_segment_id:roadId,vehicle_profile_id:profile.id,version:0,
    observation_state:"missing",analysis_result_id:null,ai_color:null,raw_free_width_m:null,free_width_m:null});
  let records=[missing("direct"),missing("detour")];
  const store=createSharedPhotoWidths({base:{...photoStore(),start:async()=>{},stop(){}},
    request:async path=>path==="/catalog" ? {dataset_id:"real",vehicle_profiles:[profile]}
      : {items:records,next_cursor:null},schedule:()=>1,cancel(){}});
  t.after(()=>store.stop());await store.start();
  S.map=simpleMap().map;routing.initRoute(costs);
  const evaluate=()=>routing.computeRouteChoices(from,to,{edgePolicy:widthEdgePolicy(vehicleWidth,{
    photoStore:store,vehicleProfileId:profile.id,sharedWidthComparison:true})}).safe;
  const initial=evaluate();
  assert.equal(initial.ok,true,initial.reason);
  assert.deepEqual(initial.features.map(feature=>feature.properties.seg_uid),["detour"],
    "미관측을 모두 회색으로 만들면 짧지만 도면 폭이 부족한 direct를 잘못 추천한다");
  assert.equal(initial.features[0].properties.demo_verdict,"clear");
  assert.equal(initial.features[0].properties.demo_width_source,"gis");

  records=[{...missing("direct"),version:1,observation_state:"current",analysis_result_id:"current-direct",
    ai_color:"green",raw_free_width_m:5,free_width_m:4.7},missing("detour")];
  await store.refreshShared();
  const measured=evaluate();
  assert.deepEqual(measured.features.map(feature=>feature.properties.seg_uid),["direct"]);
  assert.equal(measured.features[0].properties.demo_width_source,"shared");
  assert.equal(measured.features[0].properties.demo_analysis_result_id,"current-direct");
  store.noteAnalysis({photo:{photoId:"failed-new-photo",roadId:"direct",version:1},analysis:{status:"failed"}});
  assert.deepEqual(evaluate().features.map(feature=>feature.properties.seg_uid),["detour"],
    "새 사진 실패를 기존 AI 성공이나 도면으로 덮지 않는다");
  assert.deepEqual(features,before,"시험 중 원본 GIS 폭·색을 수정하지 않는다");
});

test("#416 같은 신고에서 다른 방향의 초록과 다음 촬영 회차가 막힌 직행로를 다시 열지 않는다",async t=>{
  const {costs,from,to}=graphFixture();
  S.map=simpleMap().map;routing.initRoute(costs);
  const profile={id:ANALYSIS_DEFAULTS.vehicleProfileId,name:"합성 중형차",input_width_m:vehicleWidth};
  const config={vehicleProfileId:profile.id,configId:ANALYSIS_DEFAULTS.configId};
  const responses=new Map();
  function measuredItem(roadId,direction,{color,raw,free,publication="published",capturedAt="2026-11-06T01:00:00Z"}){
    const item={road_segment_id:roadId,direction_id:direction,camera_id:"junction",scene_version:"scene-1",
      captured_at:capturedAt,client_run_id:`run-${direction}`,photo_id:`photo-${direction}`,
      analysis_status:"succeeded",analysis_photo_id:`photo-${direction}`,job_id:`job-${direction}`,analysis_result_id:`result-${direction}`};
    responses.set(`/photos/${item.photo_id}`,{...item,scenario_id:"scenario-1",source_kind:"simulation",version:1});
    responses.set(`/analysis-jobs/${item.job_id}`,{job_id:item.job_id,photo_id:item.photo_id,
      status:"succeeded",client_run_id:item.client_run_id,result:{analysis_result_id:item.analysis_result_id,status:"succeeded",
        road_segment_id:roadId,vehicle_profile_id:profile.id,config_id:config.configId,raw_free_width_m:raw,
        free_width_m:free,vehicle_width_m:vehicleWidth,vehicle_width_state:"confirmed",margin_m:free-vehicleWidth,
        passage_deduction_m:0.3,passage_deduction_state:"applied",color,publication_status:publication,
        publication_reason_code:publication==="history_only" ? "superseded_input" : null,
        road_status_version:publication==="published" ? 2 : null}});
    return item;
  }
  const items=[measuredItem("direct","east",{color:"red",raw:2.3,free:2.0,publication:"history_only"}),
    measuredItem("direct","west",{color:"green",raw:4.3,free:4.0})];
  responses.set("/catalog",{dataset_id:"simulation",vehicle_profiles:[profile]});
  responses.set("/roads/status",{items:[{road_segment_id:"direct",vehicle_profile_id:profile.id,version:2,
    observation_state:"current",analysis_result_id:"result-west",ai_color:"green",raw_free_width_m:4.3,free_width_m:4}],next_cursor:null});
  const request=async path=>{
    assert.ok(responses.has(path),path);
    return responses.get(path);
  };
  const store=createSharedPhotoWidths({base:{...photoStore(),start:async()=>{},stop(){}},request,schedule:()=>1,cancel(){}});
  t.after(()=>store.stop());await store.start();
  const captures=createCaptureResults({roadWidths:store,request,photos:{setCaptureScope(){},replaceCapturePhotos:()=>true}});
  const policy=widthEdgePolicy(vehicleWidth,{photoStore:store,vehicleProfileId:profile.id,sharedWidthComparison:true,forRouting:true});
  const routeIds=()=>routing.computeRouteChoices(from,to,{edgePolicy:policy}).safe.features.map(f=>f.properties.seg_uid);
  const direct=()=>policy(S.DATA.segRaw[0].properties,{meters:100});
  const contextId="dispatch-1";
  captures.begin({contextId,config});
  await store.refreshShared({once:true});
  assert.deepEqual(routeIds(),["direct"],"촬영 전에는 짧은 직행로가 안전 경로다");
  const round={context_id:contextId,capture_request_id:"round-1",vehicle_profile_id:profile.id,
    config_id:config.configId,scenario_id:"scenario-1",status:"completed",version:3,items};
  await captures.apply(round,{contextId});
  assert.equal(direct().denied,true,"서버의 마지막 게시색은 초록이어도 동쪽 사진은 통행 불가다");
  assert.deepEqual(routeIds(),["detour"]);
  captures.beginRound(null);
  captures.beginRound("round-2");
  await captures.apply({...round,capture_request_id:"round-2",status:"pending",version:1,items:[]},{contextId});
  assert.equal(direct().denied,true,"같은 신고에서 앞선 회차의 차단은 새 회차에도 남는다");
  assert.deepEqual(routeIds(),["detour"]);
  const detourItem=measuredItem("detour","north",{color:"green",raw:4.3,free:4.0,capturedAt:"2026-11-06T01:00:15Z"});
  const statuses=responses.get("/roads/status");
  statuses.items.push({...statuses.items[0],road_segment_id:"detour",analysis_result_id:detourItem.analysis_result_id});
  await captures.apply({...round,capture_request_id:"round-2",items:[detourItem]},{contextId});
  const detourEvidence=policy(S.DATA.segRaw[1].properties,{meters:200}).properties;
  assert.equal(detourEvidence.demo_analysis_result_id,detourItem.analysis_result_id);
  assert.equal(detourEvidence.demo_capture_request_id,"round-2");
  assert.equal(direct().properties.demo_capture_request_id,"round-1");
  assert.equal(direct().denied,true,"우회 도로만 분석한 회차가 끝나도 직행로 차단을 유지한다");
  assert.deepEqual(routeIds(),["detour"]);
  captures.begin({contextId:"dispatch-2",config});
  await store.refreshShared({once:true});
  assert.deepEqual(routeIds(),["direct"],"다른 신고는 이전 회차 판정을 물려받지 않는다");

  // 도면에서 좁은 직행로를 배제한 신고. 서쪽 사진은 충분한 폭을 확인하고, 다른 도로는 아직 분석 중이다.
  const newContext="dispatch-3";
  S.DATA.segRaw[0].properties.width_min_m=2.6;
  routing.initRoute(costs);
  captures.begin({contextId:newContext,config});
  await store.refreshShared({once:true});
  assert.deepEqual(routeIds(),["detour"]);
  const openRoad=items.find(item=>item.direction_id==="west");
  const waiting={...openRoad,camera_id:"other-camera",road_segment_id:"detour",client_run_id:"other-run",
    photo_id:null,job_id:null,analysis_photo_id:null,analysis_result_id:null,analysis_status:"pending"};
  await captures.apply({...round,context_id:newContext,capture_request_id:"round-3",status:"running",
    version:2,items:[openRoad,waiting]},{contextId:newContext});
  assert.deepEqual(routeIds(),["detour"],"다른 방향을 분석 중이면 초록 하나가 먼저 도착해도 도면 안내를 유지한다");
  await captures.apply({...round,context_id:newContext,capture_request_id:"round-3",status:"partial",
    version:3,items:[openRoad,{...waiting,analysis_status:"failed",reason_message:"촬영 실패"}]},{contextId:newContext});
  assert.deepEqual(routeIds(),["direct"],"회차가 끝나면 실제 촬영 폭과 실패 상태를 적용해 새 경로를 안내한다");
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
