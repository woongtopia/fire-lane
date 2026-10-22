/* 등록된 CCTV 설치 좌표로 경로 주변 목록을 만들고 사진은 부가 자료로 연결한다.
   실제 발행 자료와 명시한 합성 경계 자료를 사용하며 화면 수명 검사는 지도 조작만 스텁이다. */
import assert from "node:assert/strict";
import {readFileSync} from "node:fs";
import {createRequire} from "node:module";
import test from "node:test";
import vm from "node:vm";
import {collectRoutePhotos,createRoutePhotos,routePhotosHTML} from "../web/js/ui/route-photos.js";

const {JSDOM} = createRequire(import.meta.url)("jsdom");
const read = path => readFileSync(new URL(`../web/${path}`,import.meta.url),"utf8");
const {groups} = JSON.parse(read("demo-photo-sites.json"));
const {associations} = JSON.parse(read("demo-road-photos.json"));
const segments = JSON.parse(read("data/segments.geojson")).features;
const cameras = JSON.parse(read("data/cctv.geojson")).features;
const actualInstallations=()=>({cctvFeatures:cameras,radiusM:25});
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
const photoButtons = html => buttons(html).filter(action => action.startsWith("route-photo:"));
const iconUrl="data:image/png;base64,dGVzdA==";
const selectedIconUrl="data:image/png;base64,c2VsZWN0ZWQ=";
const getCctvIconUrl=({selected=false}={})=>selected ? selectedIconUrl : iconUrl;

function photoSupport(initial=catalog){
  let current = initial, closes = 0, selectedSiteId=null, nearbyCoverage=null;
  const listeners = new Set(),selectionListeners=new Set(),opened = [],located = [];
  const select=siteId=>{
    if(selectedSiteId===siteId) return;
    selectedSiteId=siteId;
    for(const listener of [...selectionListeners]) listener();
  };
  return {
    getCatalog:() => current,
    subscribeCatalog(listener){listeners.add(listener);return () => listeners.delete(listener);},
    getSelectedSiteId:()=>selectedSiteId,
    subscribeSelection(listener){selectionListeners.add(listener);return()=>selectionListeners.delete(listener);},
    setNearbyRoadCoverage(value){nearbyCoverage=value;},
    get nearbyCoverage(){return nearbyCoverage;},
    closeScopedPhotos(){closes++;select(null);},
    openSite(siteId,options){opened.push({siteId,...structuredClone(options)});select(siteId);},
    locateSite(siteId){located.push(siteId);select(siteId);return true;},
    publish(next){current=next;for(const listener of [...listeners]) listener();},
    get listenerCount(){return listeners.size;},
    get selectionListenerCount(){return selectionListeners.size;},
    get closes(){return closes;},
    listeners,selectionListeners,opened,located,select,
  };
}

// 공간 경계 회귀용 합성 자료이며 실제 CCTV 관측·사진 연결을 뜻하지 않는다.
const syntheticRoad=(id,coordinates,label=id)=>({type:"Feature",properties:{seg_uid:id,road_name:label},
  geometry:{type:"LineString",coordinates}});
const syntheticCamera=(id,coordinates)=>({type:"Feature",properties:{cctv_site_id:id},
  geometry:{type:"Point",coordinates}});

// 설치 자료와 사진 목록의 관계를 검증하는 합성 입력이다.
function sourceFixture(){
  const input={ok:true,features:[syntheticRoad("first-road",[[0,0],[.002,0]],"제봉로222번길"),
    syntheticRoad("second-road",[[.002,0],[.004,0]],"제봉로212번길")]};
  const cctvFeatures=[syntheticCamera("last",[.0035,0]),syntheticCamera("outside-with-photo",[.001,26/111320]),
    syntheticCamera("first",[.0005,0]),syntheticCamera("without-photo",[.0025,0]),
    syntheticCamera("invalid-with-photo",[NaN,0])];
  cctvFeatures[2].properties.소재지도로명주소="광주광역시 동구 제봉로222번길 2";
  const localCatalog={status:"ready",groups:[
    {siteId:"first",coordinates:[.003,0],address:"사진 자료의 다른 주소",photos:[{url:"./first.jpg"},{url:"./outside-route.jpg"}]},
    {siteId:"last",coordinates:[.001,0],photos:[{url:"./last.jpg"}]},
    {siteId:"outside-with-photo",coordinates:[.001,0],photos:[{url:"./far.jpg"}]},
    {siteId:"not-in-source",coordinates:[.001,0],photos:[{url:"./unknown.jpg"}]},
    {siteId:"invalid-with-photo",coordinates:[.001,0],photos:[{url:"./invalid.jpg"}]},
  ],roadLinks:new Map([["./first.jpg","first-road"],["./outside-route.jpg","outside-route"],
    ["./last.jpg","second-road"],["./far.jpg","first-road"],["./unknown.jpg","first-road"],["./invalid.jpg","first-road"]])};
  return {input,cctvFeatures,localCatalog};
}

test("경로 25m 이내의 설치 CCTV만 사진 유무와 무관하게 출발→목적지 순서로 모은다",()=>{
  const {input,cctvFeatures,localCatalog}=sourceFixture(),before=JSON.stringify({input,cctvFeatures,localCatalog});
  const evidence=collectRoutePhotos(input,localCatalog,{cctvFeatures,radiusM:25});
  assert.equal(evidence.cctvStatus,"ready");
  assert.deepEqual(evidence.sites.map(site=>site.siteId),["first","without-photo","last"]);
  assert.deepEqual(evidence.sites.map(site=>site.order),[1,2,3]);
  assert.deepEqual(evidence.sites.map(site=>site.photoUrls),[["./first.jpg"],[],["./last.jpg"]]);
  assert.equal(evidence.sites[0].address,cctvFeatures[2].properties.소재지도로명주소);
  assert.deepEqual(urls(evidence),["./first.jpg","./last.jpg"]);
  assert.equal(evidence.roads.reduce((n,road)=>n+road.photos.length,0),2,
    "반경 밖·미등록·좌표 무효 CCTV의 사진을 집계하지 않는다");
  assert.equal(JSON.stringify({input,cctvFeatures,localCatalog}),before);
});

test("설치 자료가 없거나 좌표가 무효이면 사진 목록의 좌표로 CCTV 후보를 대신 만들지 않는다",()=>{
  const {input,cctvFeatures,localCatalog}=sourceFixture();
  for(const source of [null,undefined]){
    const evidence=collectRoutePhotos(input,localCatalog,{cctvFeatures:source,radiusM:25});
    assert.equal(evidence.cctvStatus,"unavailable");
    assert.deepEqual(evidence.sites,[]);
    const doc=fragment(routePhotosHTML(evidence));
    assert.match(doc.textContent,/CCTV 설치.*자료/);
    assert.doesNotMatch(doc.textContent,/등록된 CCTV가 없습니다/);
    assert.deepEqual(photoButtons(routePhotosHTML(evidence)),[]);
    assert.deepEqual(buttons(routePhotosHTML(evidence)),["route-frame"]);
  }
  const empty=collectRoutePhotos(input,localCatalog,{cctvFeatures:[],radiusM:25});
  assert.equal(empty.cctvStatus,"ready","빈 등록 목록과 설치 자료 미제공을 구분한다");
  assert.deepEqual(empty.sites,[]);
  const invalid=collectRoutePhotos(input,localCatalog,{cctvFeatures:cctvFeatures.slice(-1),radiusM:25});
  assert.deepEqual(invalid.sites,[]);
});

test("설치 CCTV가 없는 경로는 빈 목록만 안내하며 미연결 도로 목록·도로 이동 버튼을 만들지 않는다",()=>{
  const {input,localCatalog}=sourceFixture();
  for(const radiusM of [25,40]){
    const evidence=collectRoutePhotos(input,localCatalog,{cctvFeatures:[],radiusM});
    const doc=fragment(routePhotosHTML(evidence));
    assert.equal(doc.querySelector("h3").textContent,"추천 경로의 CCTV");
    assert.ok(doc.textContent.includes("출발 → 목적지 순서 · 0개 CCTV"));
    assert.ok(doc.textContent.includes(`경로에서 ${radiusM}m 이내에 등록된 CCTV가 없습니다.`));
    assert.equal(doc.querySelector(".route-photo-missing"),null);
    assert.equal(doc.querySelectorAll("details,[data-act^='route-photo:']").length,0);
    assert.deepEqual(buttons(routePhotosHTML(evidence)),["route-frame"]);
  }
  const photos=photoSupport(localCatalog),view=createRoutePhotos({photos,
    getNearbyCctvs:()=>({cctvFeatures:[],radiusM:25})});
  view.setRoute(input);
  assert.equal(view.handleAction("route-road:first-road"),false);
  assert.deepEqual(photos.located,[]);
  view.destroy();
});

test("전체 경로 버튼은 제목 옆에 아이콘과 접근 가능한 이름을 표시하고 사진 상태와 독립적으로 제공한다",()=>{
  const {input,cctvFeatures,localCatalog}=sourceFixture();
  for(const status of ["ready","loading","error"]){
    const evidence=collectRoutePhotos(input,{...localCatalog,status},{cctvFeatures,radiusM:25});
    const doc=fragment(routePhotosHTML(evidence));
    const heading=doc.querySelector("h3"),button=doc.querySelector('[data-act="route-frame"]');
    assert.ok(button);
    assert.equal(button.type,"button");
    assert.equal(button.getAttribute("aria-label"),"전체 경로 보기");
    assert.match(button.textContent,/전체 경로/);
    assert.equal(button.querySelector("svg")?.getAttribute("aria-hidden"),"true");
    assert.equal(heading.parentElement,button.parentElement,"CCTV 제목과 전체 경로 버튼을 같은 행에 둔다");
    assert.equal(doc.querySelectorAll('[data-act="route-frame"]').length,1);
  }
  const photos=photoSupport(localCatalog),view=createRoutePhotos({photos,
    getNearbyCctvs:()=>({cctvFeatures,radiusM:25})});
  assert.equal(view.summaryHTML(),"","경로가 없으면 전체 경로 버튼도 없다");
  view.setRoute(input);
  const closes=photos.closes;
  let overviewCloses=0;
  photos.closePhotosForOverview=()=>{overviewCloses++;};
  assert.equal(view.handleAction("route-frame"),false,"전체 경로 맞춤은 OD의 기존 지도 동작에 전달한다");
  assert.equal(overviewCloses,1,"기존 지도 동작에 넘기기 전에 전체 보기를 위한 사진창 닫기를 요청한다");
  assert.equal(photos.closes,closes);
  assert.deepEqual(photos.located,[]);
  assert.deepEqual(photos.opened,[]);
  view.setRoute(null);
  assert.equal(view.summaryHTML(),"");
  view.destroy();
  assert.equal(view.handleAction("route-frame"),false);
  assert.equal(overviewCloses,1,"종료한 목록은 사진창을 닫지 않는다");
});

test("포함된 CCTV에는 현재 경로 도로의 사진만 부가하고 다른 방향 사진은 열지 않는다",()=>{
  const {input,cctvFeatures,localCatalog}=sourceFixture(),photos=photoSupport(localCatalog);
  const view=createRoutePhotos({photos,getNearbyCctvs:()=>({cctvFeatures,radiusM:25})});
  view.setRoute(input);
  view.handleAction("route-photo:first");
  assert.deepEqual(photos.opened[0].photoUrls,["./first.jpg"]);
  assert.match(photos.opened[0].scopeLabel,/추천 경로/);
  view.handleAction("route-photo:without-photo");
  assert.deepEqual(photos.located,["without-photo"]);
  for(const siteId of ["outside-with-photo","not-in-source","invalid-with-photo"])
    view.handleAction(`route-photo:${siteId}`);
  assert.equal(photos.opened.length,1,"사진이 있어도 설치 후보에서 빠진 CCTV를 열지 않는다");
  assert.equal(photos.located.length,1);
  const doc=fragment(view.summaryHTML());
  assert.ok(doc.textContent.includes("출발 → 목적지 순서 · 3개 CCTV"));
  assert.match(doc.querySelector('[data-act="route-photo:without-photo"]').textContent,/사진 없음/);
  assert.equal(doc.querySelector(".route-photo-missing"),null);
  view.destroy();
});

test("사진 목록의 로딩·실패·도착은 설치 CCTV의 구성과 진행 순서를 바꾸지 않는다",()=>{
  const {input,cctvFeatures,localCatalog}=sourceFixture();
  let previous;
  for(const photoCatalog of [{status:"loading"},{status:"error"},localCatalog]){
    const evidence=collectRoutePhotos(input,photoCatalog,{cctvFeatures,radiusM:25});
    const positions=evidence.sites.map(site=>[site.siteId,site.order,site.primaryRoad.id,site.routePositionM]);
    assert.deepEqual(positions.map(site=>site[0]),["first","without-photo","last"]);
    if(previous) assert.deepEqual(positions,previous);
    previous=positions;
    assert.equal(evidence.cctvStatus,"ready");
    assert.equal(evidence.sites.every(site=>Number.isFinite(site.routePositionM)),true);
  }
});

test("사진 없는 CCTV를 선택해도 현재 경로의 25m 이내 조각만 전달하고 다른 선택·해제 시 바꾼다",()=>{
  const {input,cctvFeatures,localCatalog}=sourceFixture(),photos=photoSupport({status:"loading"});
  let changes=0,selections=0;
  const view=createRoutePhotos({photos,getNearbyCctvs:()=>({cctvFeatures,radiusM:25}),
    onChange(){changes++;},onSelectionChange(){selections++;}});
  view.setRoute(input);
  assert.equal(photos.nearbyCoverage,null);
  view.handleAction("route-photo:without-photo");
  const coverage=photos.nearbyCoverage;
  assert.equal(coverage.siteId,"without-photo");
  assert.deepEqual(coverage.collection.features.map(f=>f.properties.seg_uid),["second-road"]);
  const coords=coverage.collection.features[0].geometry.coordinates;
  assert.ok(coords[0][0]>.002 && coords.at(-1)[0]<.004,"도로 전체를 강조하지 않는다");
  for(const point of coords) assert.ok(Math.abs(point[0]-.0025)*111320<=25+1e-8);
  assert.equal(changes,0,"CCTV 선택으로 경로를 다시 계산하거나 목록을 다시 만들지 않는다");
  assert.equal(selections,1);
  assert.match(fragment(view.summaryHTML()).textContent,/보라색.*25m 이내의 경로 구간/);
  assert.match(fragment(view.summaryHTML()).textContent,/실제 촬영 범위는 미확인/);
  photos.publish(localCatalog);
  assert.equal(photos.nearbyCoverage,coverage,"사진 목록이 늦게 도착해도 설치 좌표 근접 구간은 유지한다");
  photos.select("first");
  assert.equal(photos.nearbyCoverage.siteId,"first");
  assert.deepEqual(photos.nearbyCoverage.collection.features.map(f=>f.properties.seg_uid),["first-road"]);
  photos.select("outside-with-photo");
  assert.equal(photos.nearbyCoverage,null,"경로 밖 CCTV 선택에 이전 근접 구간을 남기지 않는다");
  photos.select("without-photo");
  photos.select(null);
  assert.equal(photos.nearbyCoverage,null);
  view.destroy();
});

test("직접 지도에서 선택한 CCTV를 유지해도 새 경로 구간만 강조하고 종료 후 되살리지 않는다",()=>{
  const {input,cctvFeatures,localCatalog}=sourceFixture(),photos=photoSupport(localCatalog);
  // 지도에서 선택한 일반 CCTV는 경로 한정 사진창 닫기의 대상이 아니다.
  photos.closeScopedPhotos=()=>{};
  const view=createRoutePhotos({photos,getNearbyCctvs:()=>({cctvFeatures,radiusM:25})});
  view.setRoute(input);
  photos.select("without-photo");
  assert.equal(photos.nearbyCoverage.siteId,"without-photo");
  view.setRoute({ok:true,features:[input.features[0]]});
  assert.equal(photos.getSelectedSiteId(),"without-photo");
  assert.equal(photos.nearbyCoverage,null,"현재 경로에서 벗어난 CCTV의 이전 도로를 지운다");
  const short=syntheticRoad("new-road",[[.00245,0],[.00255,0]]);
  view.setRoute({ok:true,features:[short]});
  assert.deepEqual(photos.nearbyCoverage.collection.features,[short]);
  view.setRoute(null);
  assert.equal(photos.nearbyCoverage,null);
  view.setRoute(input);
  const queued=[...photos.selectionListeners][0];
  view.destroy();
  assert.equal(photos.nearbyCoverage,null);
  assert.equal(photos.selectionListenerCount,0);
  queued();
  photos.select("first");
  assert.equal(photos.nearbyCoverage,null);
});

test("CCTV 항목은 단일 순번·대표 도로명과 지도에서 만든 카메라 이미지를 보여 준다",()=>{
  const id=roadIds[0],evidence=collectRoutePhotos(route(id),catalog,actualInstallations());
  const doc=fragment(routePhotosHTML(evidence,{iconUrl}));
  const siteButton=doc.querySelector('[data-act^="route-photo:"]');
  assert.equal(siteButton.querySelectorAll(".route-photo-order").length,1);
  assert.equal(siteButton.querySelector(".route-photo-order").textContent,"1");
  assert.equal(siteButton.querySelector("img.route-photo-camera").getAttribute("src"),iconUrl);
  assert.equal(siteButton.querySelector("svg"),null,"별도 카메라 도형을 다시 만들지 않는다");
  assert.doesNotMatch(siteButton.textContent,/번째 도로/);
});

test("자동 이동을 끈 목록은 위치 이동 대신 CCTV와 도로 영역 표시를 안내한다",()=>{
  const {input,cctvFeatures,localCatalog}=sourceFixture();
  const evidence=collectRoutePhotos(input,localCatalog,{cctvFeatures,radiusM:25});
  const original=fragment(routePhotosHTML(evidence,{moveOnSelect:false}));
  for(const button of original.querySelectorAll('[data-act^="route-photo:"]'))
    assert.equal(button.title,"도로 영역 표시","사진 유무와 무관하게 같은 선택 동작을 안내한다");
  const note=original.querySelector(".route-photo-note").textContent;
  assert.ok(note.includes("항목을 누르면 CCTV와 해당 도로 영역을 표시합니다."));
  assert.doesNotMatch(note,/위치로 이동/);
  const demo=fragment(routePhotosHTML(evidence));
  for(const button of demo.querySelectorAll('[data-act^="route-photo:"]')) assert.match(button.title,/위치로 이동/);
  assert.match(demo.querySelector(".route-photo-note").textContent,/실제 CCTV 설치 위치로 이동/);
});

test("공통 목록은 사진 지원의 자동 이동 설정을 안내에 전달하고 기존 선택 처리를 유지한다",()=>{
  const {input,cctvFeatures,localCatalog}=sourceFixture();
  for(const movesMapOnSelection of [undefined,true,false]){
    const photos=photoSupport(localCatalog);
    if(movesMapOnSelection !== undefined) photos.movesMapOnSelection=movesMapOnSelection;
    const view=createRoutePhotos({photos,getNearbyCctvs:()=>({cctvFeatures,radiusM:25})});
    view.setRoute(input);
    const doc=fragment(view.summaryHTML()),button=doc.querySelector('[data-cctv-site-id="without-photo"]');
    if(movesMapOnSelection === false){
      assert.equal(button.title,"도로 영역 표시");
      assert.match(doc.querySelector(".route-photo-note").textContent,/CCTV와 해당 도로 영역을 표시합니다/);
    } else assert.match(button.title,/위치로 이동/);
    assert.equal(view.handleAction(button.dataset.act),true);
    assert.equal(photos.getSelectedSiteId(),"without-photo");
    assert.ok(photos.nearbyCoverage.collection.features.length>0,"안내 변경과 별개로 선택 도로 영역을 갱신한다");
    view.destroy();
  }
});

test("선택된 CCTV만 선택 상태와 보라색 지도 아이콘을 표시하고 미포함 지점·해제에는 선택이 없다",()=>{
  const evidence=collectRoutePhotos(route(...roadIds),catalog,actualInstallations()),selectedSiteId=evidence.sites[1].siteId;
  for(const selected of [selectedSiteId,"outside-current-route",null]){
    const doc=fragment(routePhotosHTML(evidence,{iconUrl,selectedIconUrl,selectedSiteId:selected}));
    const rows=[...doc.querySelectorAll('[data-act^="route-photo:"]')];
    assert.deepEqual(rows.map(row=>row.dataset.cctvSiteId),evidence.sites.map(site=>site.siteId));
    assert.equal(doc.querySelectorAll(".route-photo-sites .is-selected").length,selected===selectedSiteId ? 1 : 0);
    for(const row of rows){
      const isSelected=row.dataset.cctvSiteId===selected;
      assert.equal(row.getAttribute("aria-pressed"),String(isSelected));
      assert.equal(row.classList.contains("is-selected"),isSelected);
      assert.equal(row.querySelector(".route-photo-camera").getAttribute("src"),isSelected ? selectedIconUrl : iconUrl);
      assert.equal(row.querySelector(".route-photo-selection").hidden,!isSelected);
    }
  }
});

test("CCTV 선택 변경은 목록·포커스·스크롤·다른 영역의 펼침을 유지한 채 선택 표시만 갱신한다",t=>{
  const photos=photoSupport(),dom=new JSDOM('<!doctype html><body><div id="od"></div></body>');
  t.after(()=>dom.window.close());
  const root=dom.window.document.querySelector("#od");
  let selectionChanges=0,catalogChanges=0;
  const view=createRoutePhotos({photos,getCctvIconUrl,getNearbyCctvs:actualInstallations,onChange(){catalogChanges++;},
    onSelectionChange(){selectionChanges++;view.updateSelection(root);}});
  view.setRoute(route(...roadIds));
  root.innerHTML=view.summaryHTML()+'<details class="other-section"><summary>다른 정보</summary>내용</details>';
  const list=root.querySelector(".route-photo-sites"),rows=[...list.querySelectorAll("button")];
  const details=root.querySelector(".other-section");
  details.open=true;rows[0].focus();root.scrollTop=42;
  const assertSelection=siteId=>{
    for(const row of rows){
      const selected=row.dataset.cctvSiteId===siteId;
      assert.equal(row.classList.contains("is-selected"),selected);
      assert.equal(row.getAttribute("aria-pressed"),String(selected));
      assert.equal(row.querySelector(".route-photo-camera").getAttribute("src"),selected ? selectedIconUrl : iconUrl);
      assert.equal(row.querySelector(".route-photo-selection").hidden,!selected);
    }
    assert.equal(root.querySelector(".route-photo-sites"),list);
    assert.deepEqual([...list.querySelectorAll("button")],rows);
    assert.equal(root.querySelector(".other-section"),details);
    assert.equal(details.open,true);
    assert.equal(dom.window.document.activeElement,rows[0]);
    assert.equal(root.scrollTop,42);
  };
  for(const siteId of [rows[1].dataset.cctvSiteId,rows[0].dataset.cctvSiteId,"outside-current-route",null]){
    photos.select(siteId);
    assertSelection(siteId);
    const selected=fragment(view.summaryHTML()).querySelector(".route-photo-sites .is-selected");
    assert.equal(selected?.dataset.cctvSiteId ?? null,
      rows.some(row=>row.dataset.cctvSiteId===siteId) ? siteId : null,"새 HTML도 현재 선택 getter를 따른다");
  }
  assert.equal(selectionChanges,4);
  assert.equal(catalogChanges,0,"선택만 바뀔 때 전체 목록 갱신 알림을 보내지 않는다");
  assert.equal(photos.selectionListenerCount,1);
  const queued=[...photos.selectionListeners][0];
  view.destroy();
  assert.equal(photos.selectionListenerCount,0);
  photos.select(rows[1].dataset.cctvSiteId);queued();view.updateSelection(root);
  assert.equal(selectionChanges,4,"종료 후 대기 중인 선택 알림도 무시한다");
  assertSelection(null);
});

test("사진 없는 CCTV도 한 항목에 순번 하나를 표시하고 25·51번째 번호와 도로명·주소·ID를 보존한다",()=>{
  // 출력·이스케이프 경계만 검사하는 합성 입력이며 실제 CCTV 연결 자료가 아니다.
  const input={ok:true,features:Array.from({length:51},(_,index)=>syntheticRoad(`road-${index+1}`,
    [[1+index*.01,0],[1+index*.01+.002,0]],`도로 ${index+1}`))};
  const cctvFeatures=input.features.map((feature,index)=>syntheticCamera(`camera-${index+1}`,
    [1+index*.01+.001,0]));
  input.features[24].properties.road_name='<img src=x onerror="alert(1)"> & 도로';
  cctvFeatures[24].properties.cctv_site_id='camera-25\" data-injected="yes';
  cctvFeatures[24].properties.소재지도로명주소='<script>잘못된 주소</script> & 25';
  const doc=fragment(routePhotosHTML(collectRoutePhotos(input,catalog,{cctvFeatures,radiusM:25}),{iconUrl}));
  const rows=[...doc.querySelectorAll('[data-act^="route-photo:"]')];
  assert.equal(rows.length,51);
  assert.deepEqual(rows.map(row=>row.querySelector(".route-photo-order").textContent),
    Array.from({length:51},(_,i)=>String(i+1)));
  assert.ok(rows.every(row=>row.querySelectorAll(".route-photo-order").length===1));
  assert.ok(rows[24].textContent.includes(input.features[24].properties.road_name));
  assert.ok(rows[24].textContent.includes(cctvFeatures[24].properties.소재지도로명주소));
  assert.equal(rows[24].dataset.act,`route-photo:${cctvFeatures[24].properties.cctv_site_id}`);
  assert.equal(rows[24].dataset.cctvSiteId,cctvFeatures[24].properties.cctv_site_id);
  assert.equal(doc.querySelectorAll("img:not(.route-photo-camera),script,[data-injected],[onerror]").length,0);
});

test("사진 없는 CCTV 액션은 현재 경로의 설치 지점만 찾고 다른 CCTV 사진을 열지 않는다",()=>{
  const first=syntheticRoad("first",[[0,0],[.002,0]]),second=syntheticRoad("second",[[1,0],[1.002,0]]);
  const cctvFeatures=[syntheticCamera("camera-first",[.001,0]),syntheticCamera("camera-second",[1.001,0])];
  const photos=photoSupport();
  const view=createRoutePhotos({photos,getNearbyCctvs:()=>({cctvFeatures,radiusM:25})});
  const firstAction="route-photo:camera-first",secondAction="route-photo:camera-second";
  view.setRoute({ok:true,features:[first]});
  assert.equal(view.handleAction(firstAction),true);
  assert.deepEqual(photos.located,["camera-first"]);
  view.setRoute({ok:true,features:[second]});
  assert.equal(view.handleAction(firstAction),true);
  assert.equal(photos.located.length,1,"이전 경로의 CCTV로 이동하지 않는다");
  assert.equal(view.handleAction(secondAction),true);
  assert.equal(photos.located[1],"camera-second");
  for(const next of [null,{ok:false,features:[second]}]){
    view.setRoute(next);
    assert.equal(view.handleAction(secondAction),true);
    assert.equal(photos.located.length,2,"경로 해제·실패 이후 이동하지 않는다");
  }
  assert.equal(view.handleAction("compare"),false);
  assert.equal(photos.opened.length,0,"사진이 없는 도로를 다른 CCTV 사진으로 대체하지 않는다");
  view.setRoute({ok:true,features:[second]});
  view.destroy();
  assert.equal(view.handleAction(secondAction),false);
  assert.equal(photos.located.length,2,"종료 후에는 이동하지 않는다");
});

test("실제 제봉로222번길의 사진 없는 CCTV를 설치 자료에서 찾아 도로명과 함께 표시한다",()=>{
  const id="DM-192146-284307-5ICV",siteId="CCTV-071cd2486fa650c8906bee23d1c6d11a";
  const evidence=collectRoutePhotos(route(id),catalog,{cctvFeatures:cameras,radiusM:25});
  assert.equal(cameras.length,104);
  assert.deepEqual(evidence.sites.map(site=>site.siteId),[siteId]);
  assert.deepEqual(evidence.sites[0].photoUrls,[]);
  assert.deepEqual(evidence.sites[0].roads.map(road=>road.id),[id]);
  const address=cameras.find(camera=>camera.properties.cctv_site_id===siteId).properties.소재지도로명주소;
  assert.equal(evidence.sites[0].address,address,"실제 등록 설치주소를 보존한다");
  assert.deepEqual(evidence.roads[0].photos,[],"위치가 가깝다는 이유로 사진 연결을 만들지 않는다");
  const doc=fragment(routePhotosHTML(evidence,{iconUrl}));
  const button=doc.querySelector('[data-act^="route-photo:"]');
  assert.equal(button.dataset.act,`route-photo:${siteId}`);
  assert.equal(button.querySelector(".route-photo-order").textContent,"1");
  assert.match(button.textContent,/제봉로 222번길/);
  assert.ok(button.textContent.includes(address));
  assert.match(button.textContent,/사진 없음/);
  assert.equal(button.querySelector("img.route-photo-camera").getAttribute("src"),iconUrl);
});

test("근처 CCTV는 꺾인 도로의 모든 선분을 보고 25m 밖·대각선 지름길·잘못된 설치 좌표는 제외한다",()=>{
  const input={ok:true,features:[syntheticRoad("bent",[[0,0],[.002,0],[.002,.002]])]};
  const cctvFeatures=[
    syntheticCamera("within-24m",[.001,24/111320]),
    syntheticCamera("exactly-25m",[.001,25/111320]),
    syntheticCamera("outside-26m",[.001,26/111320]),
    syntheticCamera("second-leg",[.0021,.001]),
    syntheticCamera("false-diagonal",[.001,.001]),
    syntheticCamera("bad-lon",[181,0]),syntheticCamera("bad-lat",[0,91]),
    syntheticCamera("not-finite",[NaN,0]),syntheticCamera("numeric-string",["0.001",0]),
    syntheticCamera("missing-coordinate",null),
    {...syntheticCamera("not-point",[.001,0]),geometry:{type:"LineString",coordinates:[[0,0],[.002,0]]}},
  ];
  const evidence=collectRoutePhotos(input,catalog,{cctvFeatures,radiusM:25});
  assert.deepEqual(evidence.sites.map(site=>site.siteId).sort(),["exactly-25m","second-leg","within-24m"]);
  assert.ok(evidence.sites.every(site=>site.photoUrls.length===0));
  assert.equal(collectRoutePhotos(input,catalog,{cctvFeatures,radiusM:0}).sites.length,0);
});

test("같은 도로의 CCTV 3대는 자료 순서와 무관하게 진행 순서로 정렬하고 역방향에서 순서를 뒤집는다",()=>{
  const coordinates=[[0,0],[.004,0]],cctvFeatures=[
    syntheticCamera("last",[.003,0]),syntheticCamera("middle",[.002,0]),syntheticCamera("first",[.001,0]),
  ];
  const before=JSON.stringify(cctvFeatures);
  for(const [line,expected] of [[coordinates,["first","middle","last"]],
    [[...coordinates].reverse(),["last","middle","first"]]]){
    const input={ok:true,features:[syntheticRoad("same-road",line,"제봉로222번길")]};
    const evidence=collectRoutePhotos(input,catalog,{cctvFeatures,radiusM:25});
    assert.deepEqual(evidence.sites.map(site=>site.siteId),expected);
    assert.deepEqual(evidence.sites.map(site=>site.order),[1,2,3]);
    for(const [index,site] of evidence.sites.entries()){
      assert.equal(site.primaryRoad.id,"same-road");
      assert.equal(site.primaryRoad.label,"제봉로222번길","원자료 도로명을 바꾸지 않는다");
      assert.ok(Math.abs(site.routePositionM-111.32*(index+1))<.1,
        "설치 좌표를 경로에 투영한 누적거리를 사용한다");
    }
  }
  assert.equal(JSON.stringify(cctvFeatures),before);
});

test("꺾여 돌아오는 경로에서는 출발점 직선거리보다 실제 경로의 누적거리로 CCTV를 정렬한다",()=>{
  const input={ok:true,features:[syntheticRoad("bent-return",
    [[0,0],[.004,0],[.004,.004],[.001,.004],[.001,.001]])]};
  const cctvFeatures=[syntheticCamera("later-near-start",[.001,.001]),
    syntheticCamera("earlier-far-from-start",[.003,0])];
  const evidence=collectRoutePhotos(input,catalog,{cctvFeatures,radiusM:25});
  assert.deepEqual(evidence.sites.map(site=>site.siteId),["earlier-far-from-start","later-near-start"]);
  assert.ok(Math.abs(evidence.sites[0].routePositionM-333.96)<.1);
  assert.ok(Math.abs(evidence.sites[1].routePositionM-1558.48)<.1);
});

test("같은 도로를 되짚어 간 거리도 다음 CCTV의 경로 누적거리에 포함한다",()=>{
  const input={ok:true,features:[syntheticRoad("return-road",[[0,0],[.002,0]]),
    syntheticRoad("return-road",[[.002,0],[0,0]]),syntheticRoad("next-road",[[0,0],[0,.002]])]};
  const cctvFeatures=[syntheticCamera("next",[0,.001]),syntheticCamera("first",[.001,0])];
  const evidence=collectRoutePhotos(input,catalog,{cctvFeatures,radiusM:25});
  assert.deepEqual(evidence.roads.map(road=>road.id),["return-road","next-road"]);
  assert.deepEqual(evidence.sites.map(site=>site.siteId),["first","next"]);
  assert.ok(Math.abs(evidence.sites[0].routePositionM-111.32)<.1,"재통과하는 CCTV는 처음 지나는 위치를 쓴다");
  assert.ok(Math.abs(evidence.sites[1].routePositionM-556.6)<.1,"도로 목록 중복 제거로 통과 거리가 사라지지 않는다");
});

test("실제 설치 좌표·주소를 우선하고 가장 가까운 경로 도로 하나만 표시하며 검수 사진 연결은 보존한다",()=>{
  const first=syntheticRoad("first-road",[[0,0],[.002,0]],"제봉로212번길");
  const second=syntheticRoad("nearest-road",[[.002,0],[.002,.0001],[0,.0001]],"제봉로222번길");
  const group={siteId:"registered",label:"사진 촬영 지점 설명",coordinates:[.0002,0],
    address:"예전 사진 목록 주소",photos:[{url:"./first.jpg"},{url:"./elsewhere.jpg"}]};
  const localCatalog={status:"ready",groups:[group],
    roadLinks:new Map([["./first.jpg",first.properties.seg_uid],["./elsewhere.jpg","outside-route"]])};
  const camera=syntheticCamera(group.siteId,[.0018,.0001]);
  camera.properties.소재지도로명주소="광주광역시 동구 제봉로222번길 2 (장동)";
  const evidence=collectRoutePhotos({ok:true,features:[first,second]},localCatalog,
    {cctvFeatures:[camera,syntheticCamera("earlier",[.001,0])],radiusM:25});
  assert.deepEqual(evidence.sites.map(site=>site.siteId),["earlier","registered"]);
  const site=evidence.sites[1];
  assert.equal(site.primaryRoad.id,"nearest-road");
  assert.equal(site.primaryRoad.order,2);
  assert.equal(site.address,camera.properties.소재지도로명주소);
  assert.ok(Math.abs(site.routePositionM-256.036)<.1);
  assert.deepEqual(site.roads.map(road=>road.id),["first-road","nearest-road"]);
  assert.deepEqual(site.photoUrls,["./first.jpg"],"다른 도로 사진을 추가하지 않는다");
  assert.deepEqual(site.roads.map(road=>road.photos.map(photo=>photo.url)),[["./first.jpg"],[]]);
  const row=fragment(routePhotosHTML(evidence,{iconUrl})).querySelector('[data-act="route-photo:registered"]');
  assert.equal(row.querySelectorAll(".route-photo-order").length,1);
  assert.equal(row.querySelector(".route-photo-order").textContent,"2");
  assert.match(row.querySelector(".route-photo-main").textContent,/제봉로 222번길/);
  assert.doesNotMatch(row.querySelector(".route-photo-main").textContent,/제봉로\s*212번길/);
  assert.ok(row.textContent.includes(camera.properties.소재지도로명주소));
});

test("여러 도로와 가까운 같은 CCTV는 한 번 표시하고 사진 연결과 근접 연결도 중복시키지 않는다",()=>{
  const input={ok:true,features:[syntheticRoad("east-west",[[0,0],[.002,0]]),
    syntheticRoad("north-south",[[.001,-.001],[.001,.001]])]};
  const camera=syntheticCamera("crossing",[.001,.0001]);
  const evidence=collectRoutePhotos(input,catalog,{cctvFeatures:[camera,structuredClone(camera)],radiusM:25});
  assert.equal(evidence.sites.length,1);
  assert.deepEqual(evidence.sites[0].roads.map(road=>road.id),["east-west","north-south"]);
  assert.deepEqual(evidence.sites[0].roads.map(road=>road.order),[1,2]);
  assert.deepEqual(evidence.roads.map(road=>road.photos),[[],[]]);
  const linkedCameras=cameras.filter(feature=>groups.some(group=>group.siteId===feature.properties.cctv_site_id));
  const linked=collectRoutePhotos(route(...roadIds),catalog,{cctvFeatures:linkedCameras,radiusM:25});
  assert.equal(linked.sites.length,3);
  assert.equal(new Set(linked.sites.map(site=>site.siteId)).size,3);
  assert.deepEqual(urls(linked),expectedUrls(roadIds));
  assert.equal(linked.roads.reduce((sum,road)=>sum+road.photos.length,0),7);
});

test("사진이 등록된 CCTV도 현재 경로에 연결된 사진이 없으면 설치 위치를 선택한다",()=>{
  const group=groups[0],camera=cameras.find(feature=>feature.properties.cctv_site_id===group.siteId);
  const [lon,lat]=camera.geometry.coordinates;
  const feature=syntheticRoad("unlinked-road",[[lon-.0001,lat],[lon+.0001,lat]]);
  const photos=photoSupport();
  const view=createRoutePhotos({photos,getNearbyCctvs:()=>({cctvFeatures:[camera],radiusM:25})});
  view.setRoute({ok:true,features:[feature]});
  assert.deepEqual(photoButtons(view.summaryHTML()),[`route-photo:${group.siteId}`]);
  view.handleAction(`route-photo:${group.siteId}`);
  assert.deepEqual(photos.located,[group.siteId]);
  assert.deepEqual(photos.opened,[],"같은 CCTV의 다른 도로 사진을 현재 경로 사진으로 대체하지 않는다");
  view.destroy();
});

test("사진 목록 로딩·실패 중에도 실제 CCTV 위치는 조회하되 사진 없음을 확정하지 않는다",()=>{
  const input={ok:true,features:[syntheticRoad("nearby",[[0,0],[.002,0]])]};
  const cctvFeatures=[syntheticCamera("camera",[.001,0])];
  for(const status of ["loading","error"]){
    const photos=photoSupport({status});
    const view=createRoutePhotos({photos,getNearbyCctvs:()=>({cctvFeatures,radiusM:25})});
    view.setRoute(input);
    const html=view.summaryHTML();
    assert.deepEqual(photoButtons(html),["route-photo:camera"]);
    assert.match(html,status==="error" ? /자료를 불러오지 못했습니다/ : /사진 연결을 확인하고 있습니다/);
    assert.doesNotMatch(html,/연결된 사진 없음|사진 없음/);
    assert.equal(view.handleAction("route-photo:camera"),true);
    assert.deepEqual(photos.located,["camera"]);
    assert.deepEqual(photos.opened,[]);
    view.destroy();
  }
});

test("경로 실패·해제는 앞선 목록과 사진을 비우고 오래된 CCTV 버튼도 다시 열지 못한다",()=>{
  const photos=photoSupport(),view=createRoutePhotos({photos,getNearbyCctvs:actualInstallations});
  for(const next of [{ok:false,features:route(...roadIds).features},null]){
    view.setRoute(route(...roadIds));
    const oldActions=photoButtons(view.summaryHTML()),before=photos.closes;
    assert.equal(oldActions.length,4,"사진 있는 3대와 사진 없는 설치 CCTV 1대가 포함된다");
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
  const photos=photoSupport(),view=createRoutePhotos({photos,getNearbyCctvs:actualInstallations});
  const first=route(roadIds[0]),second=route(roadIds[4]);
  view.setRoute(first,"출발 A → 도착 A");
  const initial=photos.closes;
  view.setRoute(structuredClone(first),"출발 A → 도착 A");
  assert.equal(photos.closes,initial);
  view.setRoute(first,"출발 A → 도착 B");
  assert.equal(photos.closes,initial+1,"같은 도로라도 목적지가 바뀌면 이전 사진창을 닫는다");
  view.setRoute(first,"출발 B → 도착 B");
  assert.equal(photos.closes,initial+2,"출발지 변경도 이전 사진창을 닫는다");
  const oldAction=photoButtons(view.summaryHTML())[0];
  view.setRoute(second,"출발 B → 도착 B");
  assert.equal(photos.closes,initial+3);
  assert.equal(view.handleAction(oldAction),true);
  assert.equal(photos.opened.length,0,"이전 경로의 CCTV 액션은 현재 경로에 없으면 무시한다");
  view.handleAction(`route-photo:${groups[0].siteId}`);
  assert.deepEqual(photos.opened[0].photoUrls.toSorted(),expectedUrls([roadIds[4]]));
  view.destroy();
});

test("늦은 사진 목록은 최신 경로만 반영하며 로딩·실패를 사진 없음으로 표시하지 않는다",async()=>{
  const {input,cctvFeatures,localCatalog}=sourceFixture();
  const photos=photoSupport({status:"loading"});
  let html="",notifications=0;
  const view=createRoutePhotos({photos,getNearbyCctvs:()=>({cctvFeatures,radiusM:25}),
    onChange(){notifications++;html=view.summaryHTML();}});
  view.setRoute({ok:true,features:[input.features[0]]});
  assert.deepEqual(photoButtons(view.summaryHTML()),["route-photo:first"]);
  assert.match(view.summaryHTML(),/사진 연결을 확인하고 있습니다/);
  assert.doesNotMatch(view.summaryHTML(),/연결된 사진 없음/);
  view.setRoute({ok:true,features:[input.features[1]]});
  const currentActions=["route-photo:without-photo","route-photo:last"];
  assert.deepEqual(photoButtons(view.summaryHTML()),currentActions);
  await Promise.resolve().then(()=>photos.publish(localCatalog));
  assert.equal(notifications,1);
  assert.deepEqual(photoButtons(html),currentActions);
  view.handleAction("route-photo:last");
  assert.deepEqual(photos.opened[0].photoUrls,["./last.jpg"]);
  photos.publish({status:"error"});
  assert.match(html,/자료를 불러오지 못했습니다/);
  assert.doesNotMatch(html,/사진 없음/);
  assert.deepEqual(photoButtons(html),currentActions,"사진 연결 실패가 실제 CCTV를 목록에서 없애지 않는다");
  view.setRoute(null);
  photos.publish(localCatalog);
  assert.equal(html,"","경로 해제 후 늦은 자료가 이전 목록을 되살리지 않는다");
  view.destroy();
});

test("종료 시 구독과 열린 사진을 정리하고 대기 중인 알림·액션은 무시한다",()=>{
  const photos=photoSupport();
  let changes=0;
  const view=createRoutePhotos({photos,getNearbyCctvs:actualInstallations,onChange(){changes++;}});
  const queued=[...photos.listeners][0];
  view.setRoute(route(roadIds[0]));
  const action=photoButtons(view.summaryHTML())[0],before=photos.closes;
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
  const dom=new JSDOM('<!doctype html><body><div id="tip"></div><div id="od"></div></body>');
  globalThis.document=dom.window.document;
  const sources=new Map(),layers=new Map(),events=new Map(),fits=[];
  const map={
    addSource:(id,value)=>sources.set(id,{data:value.data,setData(fc){this.data=fc;}}),
    getSource:id=>sources.get(id),addLayer:value=>layers.set(value.id,structuredClone(value)),
    getLayer:id=>layers.get(id),getStyle:()=>({layers:[...layers.values()]}),moveLayer(){},
    getPaintProperty:(id,key)=>layers.get(id)?.paint?.[key],
    setPaintProperty:(id,key,value)=>{(layers.get(id).paint||={})[key]=value;},
    getLayoutProperty:(id,key)=>layers.get(id)?.layout?.[key],
    setLayoutProperty:(id,key,value)=>{(layers.get(id).layout||={})[key]=value;},
    getCenter:()=>[126.9264,35.1484],getZoom:()=>17,getPitch:()=>0,getBearing:()=>0,
    fitBounds(bounds,options){fits.push({bounds:structuredClone(bounds),options:structuredClone(options)});},
    on(event,layerOrListener,listener){
      const key=listener?`${event}:${layerOrListener}`:event;
      if(!events.has(key)) events.set(key,new Set());
      events.get(key).add(listener||layerOrListener);
    },
    off(event,listener){events.get(event)?.delete(listener);},
    fire(event){for(const listener of [...events.get(event)||[]]) listener();},
  };
  S.map=map;S.DATA={segRaw:segments,cctv:{type:"FeatureCollection",features:cameras}};S.VIEW={};
  const {initRoute}=await import("../web/js/ui/route.js");
  initRoute(JSON.parse(read("data/route_vehicle.json")));
  let places={},view,lastRoute;
  const refreshes=[],photos=photoSupport();
  const context={
    refresh(options){refreshes.push(options);lastRoute=view.compute(places);},
    setPoints(from,to){places={from,to};context.refresh();},
  };
  const {createDemoRouteView}=await import("../web/js/demo/controller.js");
  view=createDemoRouteView(context,{photos,autoStart:true,getCctvIconUrl});
  view.start();
  t.after(()=>{
    map.fire("remove");dom.window.close();globalThis.document=previous.document;
    S.map=previous.map;S.DATA=previous.data;S.VIEW=previous.view;
  });
  return {view,photos,map,sources,context,refreshes,fits,route:()=>lastRoute};
}

test("데모의 CCTV 선택 알림은 OD 목록만 즉시 갱신하고 경로 계산·목록 DOM을 유지한다",async t=>{
  const ui=await setupController(t),root=globalThis.document.querySelector("#od");
  root.innerHTML=ui.view.summaryHTML()+'<details class="other-section"><summary>다른 정보</summary>내용</details>';
  const rows=[...root.querySelectorAll('.route-photo-sites [data-cctv-site-id]')];
  assert.ok(rows.length>1);
  const list=root.querySelector(".route-photo-sites"),details=root.querySelector(".other-section");
  assert.equal(root.querySelector(".route-photo-missing"),null);
  details.open=true;rows[0].focus();
  const refreshCount=ui.refreshes.length;
  ui.photos.select(rows[1].dataset.cctvSiteId);
  assert.equal(rows[1].getAttribute("aria-pressed"),"true");
  assert.equal(rows[1].querySelector(".route-photo-camera").getAttribute("src"),selectedIconUrl);
  assert.equal(root.querySelectorAll(".route-photo-sites .is-selected").length,1);
  ui.photos.select(rows[0].dataset.cctvSiteId);
  assert.equal(rows[1].getAttribute("aria-pressed"),"false");
  assert.equal(rows[1].querySelector(".route-photo-camera").getAttribute("src"),iconUrl);
  assert.equal(rows[0].classList.contains("is-selected"),true);
  assert.equal(root.querySelector(".route-photo-sites"),list);
  assert.equal(globalThis.document.activeElement,rows[0]);
  assert.equal(details.open,true);
  assert.equal(ui.refreshes.length,refreshCount,"선택 변경 때문에 경로를 다시 계산하지 않는다");
  assert.equal(ui.view.handleAction(`route-road:${roadIds[0]}`),false,"제거된 도로 이동 액션을 처리하지 않는다");
  assert.deepEqual(ui.fits,[]);
  ui.map.fire("remove");
  assert.equal(ui.photos.selectionListenerCount,0);
});

test("실제 데모는 도로 주변 설치 자료를 전달하고 사진 없는 CCTV 위치 이동을 연결한다",async t=>{
  const ui=await setupController(t);
  const radiusM=globalThis.CONFIG.markers.find(marker=>marker.id==="m-cctv").cover.radius;
  const evidence=collectRoutePhotos(ui.route(),catalog,{cctvFeatures:cameras,radiusM});
  const site=evidence.sites.find(site=>!site.photoUrls.length);
  assert.ok(site,"실제 기본 경로에 사진 없는 주변 CCTV가 있어야 한다");
  const action=`route-photo:${site.siteId}`;
  assert.ok(buttons(ui.view.summaryHTML()).includes(action));
  const row=fragment(ui.view.summaryHTML()).querySelector(`[data-act="${action}"]`);
  assert.equal(row.querySelector("img.route-photo-camera").getAttribute("src"),iconUrl,
    "지도와 같은 CCTV 아이콘 공급자를 목록까지 전달한다");
  assert.ok(cameras.some(feature=>feature.properties.cctv_site_id===site.siteId));
  assert.equal(ui.view.handleAction(action),true);
  assert.deepEqual(ui.photos.located,[site.siteId]);
  assert.equal(ui.photos.opened.length,0);
  ui.context.setPoints(null,null);
  ui.view.handleAction(action);
  assert.deepEqual(ui.photos.located,[site.siteId],"해제된 경로의 버튼으로 다시 이동하지 않는다");
});

test("경로 CCTV 목록은 마커 레이어 이름과 무관하게 데이터 선언의 변경된 반경을 따른다",async t=>{
  const ui=await setupController(t);
  const {CONFIG}=await import("../web/js/config-access.js");
  const spec=CONFIG.markers.find(marker=>marker.data==="cctv");
  const original={id:spec.id,radius:spec.cover.radius};
  t.after(()=>{spec.id=original.id;spec.cover.radius=original.radius;});
  spec.id="review-camera-layer";
  const counts=[];
  // 실제 설치 자료에서 작은 반경과 넓은 반경을 비교한다. 제품의 25m 정본은 바꾸지 않는다.
  for(const radiusM of [1,100]){
    spec.cover.radius=radiusM;
    const evidence=collectRoutePhotos(ui.route(),catalog,{cctvFeatures:cameras,radiusM});
    const html=ui.view.summaryHTML();
    assert.deepEqual(photoButtons(html),evidence.sites.map(site=>`route-photo:${site.siteId}`),
      "레이어 id가 바뀌어도 해당 데이터 스펙의 반경으로 CCTV를 찾는다");
    assert.match(fragment(html).textContent,new RegExp(`${radiusM}m 이내`));
    counts.push(evidence.sites.length);
  }
  assert.ok(counts[1]>counts[0],"반경 변경이 실제 목록을 바꾸는 자료로 검사한다");
  assert.deepEqual(ui.fits,[],"CCTV 조회 설정 변경으로 지도를 움직이지 않는다");
});

test("실제 데모 계산은 소방차 경로만 연결하고 경로 변경·입력 해제·지도 종료와 함께 갱신한다",async t=>{
  const ui=await setupController(t);
  const vehicle=ui.route().features.map(feature=>feature.properties.seg_uid);
  const west=roadIds[4];
  assert.equal(ui.route().ok,true);
  // 복원된 도로망은 예전 우회 구역을 거치지 않을 수 있다. 실제 선택한
  // 차량 경로에 연결된 사진만 집계하며 고정 도로의 경유를 요구하지 않는다.
  for(const action of photoButtons(ui.view.summaryHTML())) ui.view.handleAction(action);
  assert.deepEqual(ui.photos.opened.flatMap(open=>open.photoUrls).sort(),expectedUrls(vehicle));
  assert.ok(ui.photos.opened.every(open=>open.photoUrls.every(url=>vehicle.includes(roadLinks.get(url)))),
    "열린 사진은 실제 선택한 차량 경로의 도로에 속해야 한다");
  ui.view.handleAction("demo-off");
  ui.context.setPoints({c:[126.92638,35.149056],roadC:[126.92638,35.149056]},
    {c:[126.926339,35.147476],roadC:[126.926339,35.147476]});
  assert.deepEqual(ui.route().features.map(feature=>feature.properties.seg_uid),[west]);
  const evidence=collectRoutePhotos(ui.route(),catalog,{cctvFeatures:cameras,
    radiusM:globalThis.CONFIG.markers.find(marker=>marker.id==="m-cctv").cover.radius});
  assert.deepEqual(photoButtons(ui.view.summaryHTML()),evidence.sites.map(site=>`route-photo:${site.siteId}`));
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
  for(const action of photoButtons(ui.view.summaryHTML())) ui.view.handleAction(action);
  assert.deepEqual(ui.photos.opened.flatMap(open=>open.photoUrls).sort(),expectedUrls(vehicle));
  assert.ok(ui.photos.opened.every(open=>!open.photoUrls.some(url=>baselineOnly.includes(roadLinks.get(url)))),
    "비교용 baseline 전용 사진은 차량 경로 목록에 섞이지 않는다");
});
