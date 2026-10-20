/* 실제 검수 사진 7장·도로 5구간으로 경로 → 사진 → CCTV 연결을 확인한다.
   도로별 집계는 실제 발행 형상, 화면 수명 검사는 지도 조작만 스텁으로 사용한다. */
import assert from "node:assert/strict";
import {readFileSync} from "node:fs";
import {createRequire} from "node:module";
import test from "node:test";
import vm from "node:vm";
import {collectRoutePhotos,createRoutePhotos,routePhotosHTML} from "../web/js/demo/route-photos.js";

const {JSDOM} = createRequire(import.meta.url)("jsdom");
const read = path => readFileSync(new URL(`../web/${path}`,import.meta.url),"utf8");
const {groups} = JSON.parse(read("demo-photo-sites.json"));
const {associations} = JSON.parse(read("demo-road-photos.json"));
const segments = JSON.parse(read("data/segments.geojson")).features;
const roadLinks = new Map(associations.map(link => [link.photo_url,link.road_id]));
const catalog = {status:"ready",groups,roadLinks};
const roadIds = [...new Set(associations.map(link => link.road_id))];
const featureById = new Map(segments.map(feature => [feature.properties.seg_uid,feature]));
const route = (...ids) => ({ok:true,features:ids.map(id => {
  assert.ok(featureById.has(id),`${id}는 실제 발행 도로에 있어야 한다`);
  return featureById.get(id);
})});
const urls = evidence => evidence.sites.flatMap(site => site.photoUrls).sort();
const expectedUrls = ids => associations.filter(link => ids.includes(link.road_id)).map(link => link.photo_url).sort();
const fragment = html => JSDOM.fragment(html);
const buttons = html => [...fragment(html).querySelectorAll("[data-act]")].map(button => button.dataset.act);

function photoSupport(initial=catalog){
  let current = initial, closes = 0;
  const listeners = new Set(), opened = [];
  return {
    getCatalog:() => current,
    subscribeCatalog(listener){listeners.add(listener);return () => listeners.delete(listener);},
    closeScopedPhotos(){closes++;},
    openSite(siteId,options){opened.push({siteId,...structuredClone(options)});},
    publish(next){current=next;for(const listener of [...listeners]) listener();},
    get listenerCount(){return listeners.size;},
    get closes(){return closes;},
    listeners,opened,
  };
}

test("실제 5개 도로의 사진 7장은 CCTV 3개로 중복 없이 묶이고 원자료를 바꾸지 않는다",()=>{
  const input=route(...roadIds),before=JSON.stringify({input,groups,associations});
  const evidence=collectRoutePhotos(input,catalog);
  assert.equal(roadIds.length,5);
  assert.equal(evidence.status,"ready");
  assert.equal(evidence.roads.length,5);
  assert.equal(evidence.sites.length,3);
  assert.equal(new Set(evidence.sites.map(site=>site.siteId)).size,3);
  assert.deepEqual(urls(evidence),expectedUrls(roadIds));
  assert.equal(urls(evidence).length,7);
  assert.equal(evidence.roads.reduce((count,road)=>count+road.photos.length,0),7);
  const html=routePhotosHTML(evidence);
  assert.equal(buttons(html).length,3);
  assert.match(html,/3개 CCTV 지점 · 7장 연결/);
  assert.equal(JSON.stringify({input,groups,associations}),before);
});

for(const id of roadIds){
  test(`실제 도로 ${id}에는 그 도로의 사진만 연결한다`,()=>{
    const evidence=collectRoutePhotos(route(id),catalog);
    assert.deepEqual(urls(evidence),expectedUrls([id]));
    assert.equal(evidence.roads.length,1);
    for(const site of evidence.sites){
      assert.deepEqual(site.roads.map(road=>road.id),[id]);
      assert.ok(site.photoUrls.every(url=>roadLinks.get(url)===id));
      assert.deepEqual(site.roads.flatMap(road=>road.photos.map(photo=>photo.url)).sort(),site.photoUrls.toSorted());
    }
  });
}

test("같은 CCTV의 세 도로 중 선택한 한 도로의 사진만 열고 다른 방향 도로 사진은 제외한다",()=>{
  const photos=photoSupport(),view=createRoutePhotos({photos});
  const id=associations.find(link=>link.photo_url.endsWith("photo-4757.jpg")).road_id;
  const site=groups.find(group=>group.photos.some(photo=>photo.url.endsWith("photo-4757.jpg")));
  assert.equal(new Set(site.photos.map(photo=>roadLinks.get(photo.url))).size,3);
  view.setRoute(route(id));
  assert.equal(view.handleAction(`route-photo:${site.siteId}`),true);
  assert.equal(photos.opened.length,1);
  assert.equal(photos.opened[0].siteId,site.siteId);
  assert.deepEqual(photos.opened[0].photoUrls.toSorted(),expectedUrls([id]));
  assert.equal(photos.opened[0].photoUrls.length,2);
  assert.match(photos.opened[0].scopeLabel,/추천 경로/);
  assert.equal(view.handleAction("compare"),false);
  view.destroy();
});

test("반복해서 통과한 도로는 첫 경로 순서를 지키고 도로·사진을 중복 집계하지 않는다",()=>{
  const ids=[roadIds[4],roadIds[2],roadIds[1]];
  const evidence=collectRoutePhotos(route(ids[0],ids[1],ids[0],ids[2],ids[1]),catalog);
  assert.deepEqual(evidence.roads.map(road=>road.id),ids);
  assert.deepEqual(evidence.roads.map(road=>road.order),[1,2,3]);
  assert.deepEqual(urls(evidence),expectedUrls(ids));
  const shared=evidence.sites.find(site=>site.roads.length===2);
  assert.deepEqual(shared.roads.map(road=>road.id),ids.slice(1));
  assert.deepEqual(shared.roads.map(road=>road.order),[2,3]);
});

test("사진 없는 실제 도로는 연결 없음과 판정 한계를 표시하고 가짜 CCTV를 만들지 않는다",()=>{
  const missing=segments.find(feature=>!roadIds.includes(feature.properties.seg_uid));
  const evidence=collectRoutePhotos(route(roadIds[0],missing.properties.seg_uid),catalog);
  assert.deepEqual(evidence.roads[1].photos,[]);
  assert.deepEqual(urls(evidence),expectedUrls([roadIds[0]]));
  const doc=fragment(routePhotosHTML(evidence));
  assert.match(doc.querySelector(".route-photo-missing").textContent,/1개 도로 · 연결된 사진 없음/);
  assert.match(doc.querySelector(".route-photo-missing li").textContent,/2번째 도로/);
  assert.match(doc.querySelector(".route-photo-note").textContent,/CCTV 부재나 통행 가능을 뜻하지 않습니다/);
  assert.equal(doc.querySelectorAll("[data-act]").length,1);
});

test("경로 실패·해제는 앞선 목록과 사진을 비우고 오래된 CCTV 버튼도 다시 열지 못한다",()=>{
  const photos=photoSupport(),view=createRoutePhotos({photos});
  for(const next of [{ok:false,features:route(...roadIds).features},null]){
    view.setRoute(route(...roadIds));
    const oldActions=buttons(view.summaryHTML()),before=photos.closes;
    assert.equal(oldActions.length,3);
    view.setRoute(next);
    assert.equal(view.summaryHTML(),"");
    assert.deepEqual(collectRoutePhotos(next,catalog),{status:"empty",roads:[],sites:[]});
    assert.equal(photos.closes,before+1);
    for(const action of oldActions) assert.equal(view.handleAction(action),true);
    assert.equal(photos.opened.length,0);
  }
  view.destroy();
});

test("경로·출발지·목적지가 바뀌면 열린 경로 사진을 닫고 동일한 재표시에는 유지한다",()=>{
  const photos=photoSupport(),view=createRoutePhotos({photos});
  const first=route(roadIds[0]),second=route(roadIds[4]);
  view.setRoute(first,"출발 A → 도착 A");
  const initial=photos.closes;
  view.setRoute(structuredClone(first),"출발 A → 도착 A");
  assert.equal(photos.closes,initial);
  view.setRoute(first,"출발 A → 도착 B");
  assert.equal(photos.closes,initial+1,"같은 도로라도 목적지가 바뀌면 이전 사진창을 닫는다");
  view.setRoute(first,"출발 B → 도착 B");
  assert.equal(photos.closes,initial+2,"출발지 변경도 이전 사진창을 닫는다");
  const oldAction=buttons(view.summaryHTML())[0];
  view.setRoute(second,"출발 B → 도착 B");
  assert.equal(photos.closes,initial+3);
  assert.equal(view.handleAction(oldAction),true);
  assert.equal(photos.opened.length,0,"이전 경로의 CCTV 액션은 현재 경로에 없으면 무시한다");
  view.handleAction(buttons(view.summaryHTML())[0]);
  assert.deepEqual(photos.opened[0].photoUrls.toSorted(),expectedUrls([roadIds[4]]));
  view.destroy();
});

test("늦은 사진 목록은 최신 경로만 반영하며 로딩·실패를 사진 없음으로 표시하지 않는다",async()=>{
  const photos=photoSupport({status:"loading"});
  let html="",notifications=0;
  const view=createRoutePhotos({photos,onChange(){notifications++;html=view.summaryHTML();}});
  view.setRoute(route(roadIds[0]));
  assert.match(view.summaryHTML(),/사진 연결을 확인하고 있습니다/);
  assert.doesNotMatch(view.summaryHTML(),/연결된 사진 없음/);
  view.setRoute(route(roadIds[4]));
  await Promise.resolve().then(()=>photos.publish(catalog));
  assert.equal(notifications,1);
  assert.deepEqual(buttons(html),[`route-photo:${groups[0].siteId}`]);
  view.handleAction(buttons(html)[0]);
  assert.deepEqual(photos.opened[0].photoUrls.toSorted(),expectedUrls([roadIds[4]]));
  photos.publish({status:"error"});
  assert.match(html,/자료를 불러오지 못했습니다/);
  assert.doesNotMatch(html,/연결된 사진 없음/);
  assert.deepEqual(buttons(html),[]);
  view.setRoute(null);
  photos.publish(catalog);
  assert.equal(html,"","경로 해제 후 늦은 자료가 이전 목록을 되살리지 않는다");
  view.destroy();
});

test("종료 시 구독과 열린 사진을 정리하고 대기 중인 알림·액션은 무시한다",()=>{
  const photos=photoSupport();
  let changes=0;
  const view=createRoutePhotos({photos,onChange(){changes++;}});
  const queued=[...photos.listeners][0];
  view.setRoute(route(roadIds[0]));
  const action=buttons(view.summaryHTML())[0],before=photos.closes;
  assert.equal(photos.listenerCount,1);
  view.destroy();
  assert.equal(photos.listenerCount,0);
  assert.equal(photos.closes,before+1);
  photos.publish(catalog);queued();
  assert.equal(changes,0);
  view.setRoute(route(...roadIds));
  assert.equal(view.summaryHTML(),"");
  assert.equal(view.handleAction(action),false);
  assert.equal(photos.opened.length,0);
});

async function setupController(t){
  globalThis.CONFIG=vm.runInNewContext(read("config.js")+"\nCONFIG;");
  const {S}=await import("../web/js/state.js");
  const previous={document:globalThis.document,map:S.map,data:S.DATA,view:S.VIEW};
  const dom=new JSDOM('<!doctype html><body><div id="tip"></div></body>');
  globalThis.document=dom.window.document;
  const sources=new Map(),layers=new Map(),events=new Map();
  const map={
    addSource:(id,value)=>sources.set(id,{data:value.data,setData(fc){this.data=fc;}}),
    getSource:id=>sources.get(id),addLayer:value=>layers.set(value.id,structuredClone(value)),
    getLayer:id=>layers.get(id),getStyle:()=>({layers:[...layers.values()]}),moveLayer(){},
    getPaintProperty:(id,key)=>layers.get(id)?.paint?.[key],
    setPaintProperty:(id,key,value)=>{(layers.get(id).paint||={})[key]=value;},
    getLayoutProperty:(id,key)=>layers.get(id)?.layout?.[key],
    setLayoutProperty:(id,key,value)=>{(layers.get(id).layout||={})[key]=value;},
    getCenter:()=>[126.9264,35.1484],getZoom:()=>17,getPitch:()=>0,getBearing:()=>0,
    on(event,layerOrListener,listener){
      const key=listener?`${event}:${layerOrListener}`:event;
      if(!events.has(key)) events.set(key,new Set());
      events.get(key).add(listener||layerOrListener);
    },
    off(event,listener){events.get(event)?.delete(listener);},
    fire(event){for(const listener of [...events.get(event)||[]]) listener();},
  };
  S.map=map;S.DATA={segRaw:segments};S.VIEW={};
  const {initRoute}=await import("../web/js/ui/route.js");
  initRoute(JSON.parse(read("data/route_vehicle.json")));
  let places={},view,lastRoute;
  const refreshes=[],photos=photoSupport();
  const context={
    refresh(options){refreshes.push(options);lastRoute=view.compute(places);},
    setPoints(from,to){places={from,to};context.refresh();},
  };
  const {createDemoRouteView}=await import("../web/js/demo/controller.js");
  view=createDemoRouteView(context,{photos,autoStart:true});
  view.start();
  t.after(()=>{
    map.fire("remove");dom.window.close();globalThis.document=previous.document;
    S.map=previous.map;S.DATA=previous.data;S.VIEW=previous.view;
  });
  return {view,photos,map,sources,context,refreshes,route:()=>lastRoute};
}

test("실제 데모 계산은 소방차 경로만 연결하고 경로 변경·입력 해제·지도 종료와 함께 갱신한다",async t=>{
  const ui=await setupController(t);
  const vehicle=ui.route().features.map(feature=>feature.properties.seg_uid);
  const west=roadIds[4];
  assert.equal(ui.route().ok,true);
  // 복원된 도로망은 예전 우회 구역을 거치지 않을 수 있다. 실제 선택한
  // 차량 경로에 연결된 사진만 집계하며 고정 도로의 경유를 요구하지 않는다.
  for(const action of buttons(ui.view.summaryHTML())) ui.view.handleAction(action);
  assert.deepEqual(ui.photos.opened.flatMap(open=>open.photoUrls).sort(),expectedUrls(vehicle));
  assert.ok(ui.photos.opened.every(open=>open.photoUrls.every(url=>vehicle.includes(roadLinks.get(url)))),
    "열린 사진은 실제 선택한 차량 경로의 도로에 속해야 한다");
  ui.view.handleAction("demo-off");
  ui.context.setPoints({c:[126.92638,35.149056],roadC:[126.92638,35.149056]},
    {c:[126.926339,35.147476],roadC:[126.926339,35.147476]});
  assert.deepEqual(ui.route().features.map(feature=>feature.properties.seg_uid),[west]);
  assert.deepEqual(buttons(ui.view.summaryHTML()),[`route-photo:${groups[0].siteId}`]);
  const count=ui.photos.opened.length;
  ui.view.handleAction(`route-photo:${groups[1].siteId}`);
  assert.equal(ui.photos.opened.length,count,"갱신 전 동쪽 CCTV 버튼은 다시 열지 않는다");
  ui.photos.publish(catalog);
  assert.deepEqual(ui.refreshes.at(-1),{frame:false},"자료 도착은 현재 출발·도착으로 화면 이동 없이 갱신한다");
  ui.context.setPoints(null,null);
  assert.equal(ui.route(),null);
  assert.equal(ui.view.summaryHTML(),"");
  ui.map.fire("remove");
  assert.equal(ui.photos.listenerCount,0);
  const refreshCount=ui.refreshes.length;
  ui.photos.publish(catalog);
  assert.equal(ui.refreshes.length,refreshCount);
});

test("국소 북·남 교차점의 차단 우회에서는 baseline 전용 도로 사진을 차량 경로에 섞지 않는다",async t=>{
  const ui=await setupController(t);
  // 서쪽 차단·동쪽 허용 가정은 유지하고 두 교차점 사이만 비교한다.
  ui.context.setPoints({c:[126.92638,35.149056],roadC:[126.92638,35.149056]},
    {c:[126.926339,35.147476],roadC:[126.926339,35.147476]});
  const baseline=ui.sources.get("compare-baseline").data.features.map(feature=>feature.properties.seg_uid);
  const vehicle=ui.route().features.map(feature=>feature.properties.seg_uid);
  const west=roadIds[4],baselineOnly=baseline.filter(id=>!vehicle.includes(id));
  assert.equal(ui.route().ok,true);
  assert.ok(baseline.includes(west),"거리 기준 경로는 서쪽 도로를 지난다");
  assert.ok(!vehicle.includes(west),"차량 경로는 서쪽 차단 도로를 제외한다");
  assert.ok(expectedUrls(baselineOnly).length>0,"사진이 있는 baseline 전용 도로로 제외 검사를 수행한다");
  assert.ok(expectedUrls(vehicle).length>0,"동쪽 우회의 실제 연결 사진도 함께 확인한다");
  for(const action of buttons(ui.view.summaryHTML())) ui.view.handleAction(action);
  assert.deepEqual(ui.photos.opened.flatMap(open=>open.photoUrls).sort(),expectedUrls(vehicle));
  assert.ok(ui.photos.opened.every(open=>!open.photoUrls.some(url=>baselineOnly.includes(roadLinks.get(url)))),
    "비교용 baseline 전용 사진은 차량 경로 목록에 섞이지 않는다");
});
