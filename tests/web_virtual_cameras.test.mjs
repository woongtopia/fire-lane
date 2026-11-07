import test from "node:test";
import assert from "node:assert/strict";
import {createVirtualCameras} from "../web/js/ui/virtual-cameras.js";
import {setDispatchScope} from "../web/js/layers/dispatch-scope.js";

const source="firelane-virtual-cameras",layer="firelane-virtual-camera-signs";
const camera=(n,scenario="scene-a",extra={})=>({camera_id:`virtual-cctv-install-abc-${n}`,scenario_id:scenario,
  display_name:`가상 CCTV ${n}`,display_number:n,longitude:126.92+n/10000,latitude:35.15,
  heading_deg:90,road_segment_id:n===1 ? "road-east" : null,created_at:"2026-11-06T01:23:45Z",...extra});
const page=(items,next_cursor=null)=>({items,next_cursor});
const scope=scenarioId=>({dataset:"simulation",scenarioId});
function deferred(){let resolve;const promise=new Promise(fn=>{resolve=fn;});return {resolve,promise};}

function mapStub(){
  const handlers=new Map(),sources=new Map([["pt-cctv",{static:true}]]),layers=new Map();
  const map={
    on(type,id,fn){if(fn===undefined){fn=id;id="";}const key=type+id;if(!handlers.has(key))handlers.set(key,new Set());handlers.get(key).add(fn);},
    off(type,id,fn){if(fn===undefined){fn=id;id="";}handlers.get(type+id)?.delete(fn);},
    fire(type,id="",event={}){for(const fn of handlers.get(type+id) || [])fn(event);},
    getLayer:id=>layers.get(id),getSource:id=>sources.get(id),
    addSource(id,options){assert.ok(!sources.has(id));sources.set(id,{data:options.data,updates:0,setData(data){this.data=data;this.updates++;}});},
    removeSource(id){assert.notEqual(id,"pt-cctv");sources.delete(id);},addLayer(spec){assert.ok(!layers.has(spec.id));layers.set(spec.id,spec);},
    removeLayer(id){assert.notEqual(id,"m-cctv-sign");layers.delete(id);},
    getLayoutProperty:(id,name)=>layers.get(id)?.layout?.[name],
    setLayoutProperty(id,name,value){layers.get(id).layout[name]=value;},
    setFilter(id,value){layers.get(id).filter=value;}
  };
  map.addLayer({id:"m-cctv-sign",source:"pt-cctv",layout:{"icon-size":0.6,visibility:"visible"}});
  return map;
}

test("시나리오의 모든 페이지를 다 확인한 뒤 설치 좌표·방향·연결 도로를 지도에 표시하고 그 카메라만 클릭한다",async t=>{
  const calls=[],seen=[],picked=[],map=mapStub();
  const api=createVirtualCameras({request:async(path,opts)=>{
    calls.push([path,opts]);
    return opts.query ? page([camera(1)]) : page([camera(2)],"next-page");
  },onChange:s=>seen.push(s.status),onPick:row=>picked.push(row)});
  t.after(()=>api.destroy());api.attachToMap(map);
  const ready=await api.setScope(scope("scene-a"));
  assert.deepEqual(seen,["loading","ready"]);assert.deepEqual(ready.items.map(c=>c.display_number),[1,2]);
  assert.deepEqual(calls.map(c=>c[0]),["/scenarios/scene-a/virtual-cameras","/scenarios/scene-a/virtual-cameras"]);
  assert.equal(calls[0][1].query,undefined);assert.deepEqual(calls[1][1].query,{cursor:"next-page"});
  const points=map.getSource(source).data.features;
  assert.equal(map.getSource("pt-cctv").static,true);assert.equal(map.getLayer(layer).source,source);
  assert.deepEqual(points[0].geometry.coordinates,[camera(1).longitude,camera(1).latitude]);assert.equal(points[0].properties.heading_deg,90);
  map.fire("click",layer,{features:[points[1]]});
  assert.deepEqual(picked,[camera(2)],"도로가 미정인 등록 카메라도 사진 조회를 위해 선택할 수 있다");
  map.fire("click",layer,{features:[{properties:{camera_id:camera(1).camera_id,scenario_id:"stale"}}]});
  assert.equal(picked.length,1);assert.equal(points[0].properties.cctv_site_id,undefined);
});

test("가상 CCTV 레이어는 지도 경고와 해제를 같은 아이콘 식으로 표시한다",async t=>{
  const map=mapStub(),first=camera(1),key=["coalesce",["get","cctv_site_id"],["get","camera_id"]];
  const alert=["match",key,[first.camera_id],"sign-cctv-needs-review","sign-cctv"];
  map.setLayoutProperty("m-cctv-sign","icon-image",alert);
  const api=createVirtualCameras({request:async()=>page([first])});
  t.after(()=>api.destroy());api.attachToMap(map);
  await api.setScope(scope("scene-a"));
  assert.deepEqual(map.getLayoutProperty(layer,"icon-image"),alert,"이미 경고가 있는 상태에서 추가한 가상 레이어");
  map.setLayoutProperty("m-cctv-sign","icon-image","sign-cctv");map.fire("styledata");
  assert.equal(map.getLayoutProperty(layer,"icon-image"),"sign-cctv");
});

test("같은 시나리오 갱신은 현재 마커를 유지하고 진행 중 호출을 공유한다. 오류 뒤 재시도와 real 전환을 구별한다",async t=>{
  const map=mapStub(),seen=[],answers=[],first=camera(1);
  const api=createVirtualCameras({request:()=>answers.shift()(),onChange:s=>seen.push(s.status)});
  t.after(()=>api.destroy());api.attachToMap(map);
  answers.push(()=>page([first]));await api.setScope(scope("scene-a"));
  const existing=map.getSource(source),tick=deferred();
  answers.push(()=>tick.promise);const pending=api.refresh();
  assert.equal(api.getState().status,"ready");assert.equal(api.refresh(),pending);
  tick.resolve(page([first]));await pending;
  assert.equal(existing,map.getSource(source));assert.equal(existing.updates,0);assert.deepEqual(seen,["loading","ready","ready"]);
  answers.push(()=>{throw Error("등록 서버 503");});const failed=await api.refresh();
  assert.equal(failed.status,"error");assert.equal(failed.error,"등록 서버 503");assert.equal(map.getSource(source),undefined);
  answers.push(()=>page([]));assert.equal((await api.refresh()).status,"ready");
  await api.setScope({dataset:"real",scenarioId:"scene-a"});assert.equal(api.getState().status,"idle");assert.equal(api.getState().scenarioId,null);
});

test("시나리오·데이터셋 변경이나 지도 종료 전에 시작한 늦은 응답은 이전 카메라와 사진을 다시 표시하지 않는다",async()=>{
  const map=mapStub(),tasks=[],calls=[],seen=[];
  const api=createVirtualCameras({request:(url,{signal})=>{const d=deferred();tasks.push(d);calls.push({url,signal});return d.promise;},
    onChange:s=>seen.push(s)});
  api.attachToMap(map);
  const old=api.setScope(scope("scene-a")),next=api.setScope(scope("scene-b"));assert.equal(calls[0].signal.aborted,true);
  tasks[1].resolve(page([camera(1,"scene-b")]));await next;
  tasks[0].resolve(page([camera(2)]));await old;
  assert.deepEqual(api.getState().items,[camera(1,"scene-b")]);assert.equal(map.getSource(source).data.features[0].properties.scenario_id,"scene-b");
  const leaving=api.refresh();await api.setScope(null);tasks[2].resolve(page([camera(3,"scene-b")]));await leaving;
  assert.equal(map.getLayer(layer),undefined);assert.equal(api.getState().status,"idle");
  const after=api.setScope(scope("scene-a"));map.fire("remove");const before=seen.length;
  tasks[3].resolve(page([camera(4)]));await after;assert.equal(seen.length,before);assert.equal(calls[3].signal.aborted,true);
});

test("계약 위반·중복 페이지·정적 지점 ID 충돌이면 부분 결과를 표시하지 않는다",async()=>{
  const good=camera(1);
  const invalid=[page([camera(1,"other")]),page([{...good,camera_id:"CCTV-static"}]),page([{...good,longitude:181}]),
    page([{...good,heading_deg:360}]),page([{...good,road_segment_id:""}]),page([good,{...good,display_number:2}]),
    page([good,{...camera(2),display_number:1}]),{items:[good]}];
  for(const bad of invalid){
    const api=createVirtualCameras({request:async()=>bad});
    const result=await api.setScope(scope("scene-a"));assert.equal(result.status,"error");assert.deepEqual(result.items,[]);api.destroy();
  }
  let count=0;
  const repeated=createVirtualCameras({request:async()=>page([camera(++count)],"same")});
  assert.match((await repeated.setScope(scope("scene-a"))).error,/다음 페이지/);repeated.destroy();
  const conflict=createVirtualCameras({request:async()=>page([good]),getStaticSiteIds:()=>new Set([good.camera_id])});
  assert.match((await conflict.setScope(scope("scene-a"))).error,/기존 GIS 지점/);conflict.destroy();
});

test("출동 반경과 기존 CCTV 표시 토글을 가상 레이어에도 적용하고 종료 시 정적 레이어는 보존한다",async t=>{
  const map=mapStub(),near=camera(1),far=camera(2,"scene-a",{longitude:127.25});
  const api=createVirtualCameras({request:async()=>page([near,far])});api.attachToMap(map);
  t.after(()=>{api.destroy();setDispatchScope(null);});
  await api.setScope(scope("scene-a"));setDispatchScope([near.longitude,near.latitude]);map.fire("styledata");
  assert.deepEqual(map.getLayer(layer).filter,["in",["get","camera_id"],["literal",[near.camera_id]]]);
  map.setLayoutProperty("m-cctv-sign","visibility","none");map.fire("styledata");
  assert.equal(map.getLayoutProperty(layer,"visibility"),"none");
  setDispatchScope(null);map.fire("styledata");assert.equal(map.getLayer(layer).filter,null);
  api.destroy();assert.equal(map.getLayer(layer),undefined);assert.equal(map.getSource(source),undefined);assert.ok(map.getLayer("m-cctv-sign"));
});
