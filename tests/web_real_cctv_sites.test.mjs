import test from "node:test";
import assert from "node:assert/strict";
import {readFileSync} from "node:fs";
import vm from "node:vm";

// 지도 모듈은 브라우저의 전역 CONFIG를 읽는다. 실제 설정 파일을 같은 방식으로 올린다.
globalThis.CONFIG=vm.runInNewContext(readFileSync(new URL("../web/config.js",import.meta.url),"utf8")+"\nCONFIG;");
const {createRealCctvSites,parseRealCctvSites}=await import("../web/js/layers/real-cctv-sites.js");
const {getDispatchScope,setDispatchScope}=await import("../web/js/layers/dispatch-scope.js");
const {S}=await import("../web/js/state.js");

const read=path=>JSON.parse(readFileSync(new URL(path,import.meta.url),"utf8"));
const site=(id,lon,lat)=>({type:"Feature",properties:{cctv_site_id:id},geometry:{type:"Point",coordinates:[lon,lat]}});
const BASE_ID="CCTV-"+"a".repeat(32),EXTRA_ID="CCTV-"+"b".repeat(32);
const config={markers:[{id:"m-cctv",data:"cctv",cover:{radius:25},parts:[]}]};

function fixture(extra=[site(EXTRA_ID,126.9253,35.15)]){
  const sources=new Map(["pt-cctv","markers","m-cctv-cov"].map(id=>[id,{data:null,setData(data){this.data=data;}}]));
  const base={type:"FeatureCollection",features:[site(BASE_ID,126.92,35.15)]};
  const state={DATA:{cctv:base},map:{getSource:id=>sources.get(id)}};
  let requests=0;const warnings=[];
  const fetcher=async()=>{requests++;return {ok:true,json:async()=>({type:"FeatureCollection",features:extra})};};
  return {state,base,sources,warnings,requests:()=>requests,
    sites:createRealCctvSites({state,config,fetcher,warn:(...args)=>warnings.push(args)})};
}

for(const first of ["real","simulation"])test(`${first} 첫 연결부터 팀 지점을 붙이고 데이터셋 전환에도 같은 지점을 유지한다`,async()=>{
  const {state,base,sources,sites,requests}=fixture();
  assert.equal(await sites.setDataset(first),true);
  assert.deepEqual(state.DATA.cctv.features.map(f=>f.properties.cctv_site_id),[BASE_ID,EXTRA_ID]);
  assert.equal(base.features.length,1,"공공 대장 원본은 바꾸지 않는다");
  assert.equal(sources.get("pt-cctv").data,state.DATA.cctv);
  assert.equal(sources.get("m-cctv-cov").data.features.length,2);
  assert.equal(await sites.setDataset(first),false);
  assert.equal(await sites.setDataset(first==="real" ? "simulation" : "real"),false);
  assert.deepEqual(state.DATA.cctv.features.map(f=>f.properties.cctv_site_id),[BASE_ID,EXTRA_ID]);
  assert.equal(await sites.setDataset(null),true);
  assert.equal(state.DATA.cctv,base);assert.equal(sources.get("pt-cctv").data,base);
  assert.equal(sources.get("m-cctv-cov").data.features.length,1);
  assert.equal(await sites.setDataset(null),false);
  assert.equal(requests(),1);
});

test("목록을 읽는 중 real에서 simulation으로 바뀌어도 추가 지점을 한 번만 붙인다",async()=>{
  const {state,sites,requests}=fixture();
  const pending=sites.setDataset("real");
  await sites.setDataset("simulation");await pending;
  assert.deepEqual(state.DATA.cctv.features.map(f=>f.properties.cctv_site_id),[BASE_ID,EXTRA_ID]);
  assert.equal(sites.isShown(),true);assert.equal(requests(),1);
});

test("목록을 읽는 중 연결이 해제되면 추가 지점을 붙이지 않는다",async()=>{
  const {state,base,sites}=fixture();
  const pending=sites.setDataset("simulation");
  await sites.setDataset(null);await pending;
  assert.equal(state.DATA.cctv,base);assert.equal(sites.isShown(),false);
});

test("대장과 겹치거나 형식이 틀린 목록은 전체를 쓰지 않고 지도는 대장만 보인다",async()=>{
  assert.throws(()=>parseRealCctvSites({type:"FeatureCollection",features:[site(BASE_ID,126.9,35.1)]},[BASE_ID]),/겹칩니다/);
  assert.throws(()=>parseRealCctvSites({type:"FeatureCollection",features:[site("camera-1",126.9,35.1)]}),/형식/);
  assert.throws(()=>parseRealCctvSites({type:"FeatureCollection",features:[site(EXTRA_ID,"126.9",35.1)]}),/형식/);
  assert.throws(()=>parseRealCctvSites({features:[]}),/형식/);
  const {state,base,sites,warnings}=fixture([site(EXTRA_ID,126.9253,35.15),site(BASE_ID,126.93,35.15)]);
  assert.equal(await sites.setDataset("real"),false);
  assert.equal(state.DATA.cctv,base);assert.equal(warnings.length,1);
});

test("출동 범위가 켜져 있으면 추가 지점도 범위 안 ID로 다시 고른다",async()=>{
  const previous=S.DATA.cctv,previousMap=S.map;
  try{
    const base={type:"FeatureCollection",features:[site(BASE_ID,126.92,35.15)]};
    S.DATA.cctv=base;S.map=null;
    const sites=createRealCctvSites({config,fetcher:async()=>({ok:true,json:async()=>({type:"FeatureCollection",
      features:[site(EXTRA_ID,126.9253,35.15)]})})});
    setDispatchScope([126.9253,35.15]);
    assert.deepEqual(getDispatchScope().ids["m-cctv"],[]);
    S.map={getSource:()=>undefined};
    await sites.setDataset("real");
    assert.deepEqual(getDispatchScope().ids["m-cctv"],[EXTRA_ID]);
    await sites.setDataset("simulation");
    assert.deepEqual(getDispatchScope().ids["m-cctv"],[EXTRA_ID]);
    await sites.setDataset(null);
    assert.deepEqual(getDispatchScope().ids["m-cctv"],[]);
  }finally{setDispatchScope(null);S.DATA.cctv=previous;S.map=previousMap;}
});

test("팀 목록 응답이 없으면 15초 제한으로 대기를 끝내고 공공 대장을 유지한다",async t=>{
  const deadline=new AbortController(),limits=[];
  t.mock.method(AbortSignal,"timeout",ms=>{limits.push(ms);return deadline.signal;});
  const base={type:"FeatureCollection",features:[site(BASE_ID,126.92,35.15)]};
  const state={DATA:{cctv:base},map:null},warnings=[];
  const sites=createRealCctvSites({state,config,fetcher:(_url,{signal})=>new Promise((resolve,reject)=>{
    assert.equal(signal,deadline.signal);
    signal.addEventListener("abort",()=>reject(signal.reason),{once:true});
  }),warn:message=>warnings.push(message)});
  const pending=sites.setDataset("simulation");
  await Promise.resolve();
  assert.deepEqual(limits,[15000]);
  deadline.abort(new DOMException("team catalog timeout","TimeoutError"));
  assert.equal(await pending,false);
  assert.equal(state.DATA.cctv,base);assert.equal(warnings.length,1);
  assert.equal(await sites.setDataset("simulation"),false);
  assert.deepEqual(limits,[15000],"실패한 추가 파일을 같은 연결에서 반복 요청하지 않는다");
});

test("발행한 추가 지점 파일은 형식이 맞고 공공 대장과 겹치지 않는다",()=>{
  const catalog=read("../web/data/cctv.geojson"),added=read("../web/real-cctv-sites.geojson");
  const features=parseRealCctvSites(added,catalog.features.map(f=>f.properties.cctv_site_id));
  assert.ok(features.some(f=>f.properties.cctv_site_id==="CCTV-b2353ec753b15bbb98ab7609644b2641"
    && f.geometry.coordinates[0]===126.925305 && f.geometry.coordinates[1]===35.149974));
});
