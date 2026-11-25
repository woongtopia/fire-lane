/* 공개용 현장 사진 팝업: 합성 메타데이터로 실제 DOM 이벤트를 검증한다. */
import assert from "node:assert/strict";
import {readFileSync} from "node:fs";
import {createRequire} from "node:module";
import test from "node:test";
import {createCctvPhotoViewer} from "../web/js/ui/cctv-photos.js";
import {createCctvPhotoApi} from "../web/js/ui/cctv-photo-api.js";
import {createPhotoReview} from "../web/js/demo/photo-review.js";

const {JSDOM} = createRequire(import.meta.url)("jsdom");
const demoGroups = JSON.parse(readFileSync(new URL("../web/demo-photo-sites.json",import.meta.url),"utf8")).groups;
const demoLinks = JSON.parse(readFileSync(new URL("../web/demo-road-photos.json",import.meta.url),"utf8")).associations;
const siteA = "CCTV-11111111111111111111111111111111";
const siteB = "CCTV-22222222222222222222222222222222";
const groups = [{siteId:siteA,label:"합성 골목 입구",address:"검수용 합성 도로 1",coordinates:[126.92015,35.15024],photos:[
  {filename:"north.jpg",label:"북쪽",capturedAt:"2026-09-28 10:00",captureCoordinates:[126.92018,35.15029],captureAccuracyM:3.25,url:"./assets/demo/cctv/north.jpg"},
  {filename:"south.jpg",label:"남쪽",capturedAt:null,url:"./assets/demo/cctv/south.jpg"},
]},{siteId:siteB,label:"합성 빈 지점",photos:[]}];

function setup(t,{url="http://localhost:8000/demo.html",records=groups,native=false,selectedIconUrl,getPhotoRoad,onPhotoChange,onClose,management,review,analysis=false,sharedEvidence=null}={}){
  const dom = new JSDOM('<!doctype html><body><button id="map-focus">지도</button><button id="map-other">다른 지도 도구</button></body>',{url});
  globalThis.document = dom.window.document;
  dom.window.HTMLDialogElement.prototype.showModal = () => assert.fail("사진창은 지도를 막는 모달로 열지 않는다");
  if(native){
    dom.window.HTMLDialogElement.prototype.show = function(){this.setAttribute("open","");};
    dom.window.HTMLDialogElement.prototype.close = function(){
      this.removeAttribute("open"); this.dispatchEvent(new dom.window.Event("close"));
    };
  }
  const viewer = createCctvPhotoViewer({groups:records,selectedIconUrl,getPhotoRoad,onPhotoChange:onPhotoChange && ((group,photo) => {
    assert.equal(document.querySelector("dialog").open,true,"사진 변경 통지는 팝업이 열린 뒤 전달해 지도 배치에 크기를 사용할 수 있다");
    onPhotoChange(group,photo);
  }),onClose,management,review,analysis,sharedEvidence});
  viewer.init();
  const find = selector => document.querySelector(selector);
  const open = (id=siteA,spec="m-cctv") => viewer.open({spec:{id:spec},properties:{cctv_site_id:id}});
  const imageEvent = name => find(".cctv-photo-image").dispatchEvent(new dom.window.Event(name));
  t.after(() => {viewer.destroy(); dom.window.close();});
  return {viewer,find,open,imageEvent,w:dom.window};
}

test("사진창은 닫기를 왼쪽에, 정보를 현재 골목 설명 바로 오른쪽에 표시한다",t=>{
  const selectedIconUrl="data:image/png;base64,c2VsZWN0ZWQ=";
  const ui=setup(t,{records:demoGroups,selectedIconUrl});
  ui.open(demoGroups[1].siteId);
  const camera=ui.find(".cctv-photo-camera"),toggle=ui.find(".cctv-photo-info-toggle");
  const row=ui.find(".cctv-photo-title-row"),site=ui.find(".cctv-photo-site");
  const close=ui.find(".cctv-photo-close"),toolbar=ui.find(".cctv-photo-toolbar");
  assert.equal(camera.getAttribute("src"),selectedIconUrl);
  assert.equal(camera.hidden,false);
  assert.equal(camera.alt,"선택된 CCTV");
  // 2026-10-30 사용자 요청: 왼쪽 맨 앞은 목록 복귀(←), 닫기(✕)는 머리글 오른쪽 끝이다. 목록 창이 없는 화면에서는 ← 를 숨긴다.
  assert.equal(row.firstElementChild,ui.find(".cctv-photo-back"),"목록 복귀(←)가 왼쪽 묶음의 맨 앞이다");
  assert.equal(ui.find(".cctv-photo-back").hidden,true,"목록 창 동작이 없으면 ← 를 숨긴다");
  assert.equal(close.parentElement,toolbar,"닫기는 왼쪽 묶음이 아니라 머리글 줄에 직접 둔다");
  assert.equal(toolbar.lastElementChild,close,"닫기가 머리글 오른쪽 끝이다");
  assert.equal(toolbar.firstElementChild,row.closest(".cctv-photo-heading"));
  assert.equal(camera.parentElement,site.parentElement,"선택 CCTV 아이콘은 중앙 제목 묶음에 둔다");
  assert.equal(camera.nextElementSibling,site,"선택 CCTV 아이콘은 지점 제목 바로 왼쪽에 둔다");
  assert.equal(toolbar.children[1],site.closest(".cctv-photo-site-controls"));
  assert.equal(site.nextElementSibling,toggle,"정보 버튼은 지점·방향 제목 바로 오른쪽에 둔다");
  assert.equal(ui.find(".cctv-photo-header .cctv-photo-road"),null,"사진창 상단에는 도로 범례를 표시하지 않는다");
  assert.ok(ui.find(".cctv-photo-info .cctv-photo-road"),"연결 도로 정보는 정보 패널에서 확인한다");
  assert.equal(site.textContent,"백서로224번길 접점 · 동쪽 골목");
  const title=ui.find(`#${ui.find("dialog").getAttribute("aria-labelledby")}`);
  assert.equal(title.textContent,"현장 촬영 사진");
  assert.ok(title.classList.contains("cctv-photo-sr-only"));
  toggle.click();
  assert.equal(ui.find(".cctv-photo-info").hidden,false);
  assert.equal(toggle.getAttribute("aria-expanded"),"true");
  assert.match(ui.find(".cctv-photo-info").textContent,/현장 촬영 사진 · 실시간 CCTV 영상이 아닙니다/);
  toggle.click();
  assert.equal(ui.find(".cctv-photo-info").hidden,true);
  ui.open(demoGroups[0].siteId);
  assert.equal(site.textContent,demoGroups[0].label,"다른 지점에서도 골목 설명을 갱신한다");
  assert.equal(camera.getAttribute("src"),selectedIconUrl,"다른 지점도 같은 선택 CCTV 아이콘을 사용한다");
  close.click();
  assert.equal(ui.find("dialog").open,false,"왼쪽으로 옮긴 닫기 버튼으로 사진창을 닫는다");
});

test("시연 프레임 6장의 녹화일과 원본 촬영일을 구분하고 일반 사진을 열면 날짜 표시를 복원한다",t=>{
  const ui=setup(t,{records:demoGroups});
  const status=ui.find(".cctv-photo-timestamp");
  let frames=0;
  for(const group of demoGroups){
    for(const photo of group.photos.filter(item=>item.url.includes("/photo-frame-"))){
      const marker={spec:{id:"m-cctv"},properties:{cctv_site_id:group.siteId}};
      ui.viewer.open(marker,{photoUrls:[photo.url]});
      ui.imageEvent("load");
      assert.equal(status.textContent,"시연 영상 녹화일 2026-11-19\n원본 촬영일 미확인");
      assert.equal(ui.find(".cctv-photo-captured-label").textContent,"원본 촬영일");
      assert.equal(ui.find(".cctv-photo-captured").textContent,"미확인");
      frames++;
    }
  }
  assert.equal(frames,6);
  ui.open(demoGroups[0].siteId);
  ui.imageEvent("load");
  assert.equal(status.textContent,"촬영 시각 미확인");
  assert.equal(ui.find(".cctv-photo-captured-label").textContent,"촬영 시각");
  assert.equal(ui.find(".cctv-photo-captured").textContent,"2026-09-23");
});

test("실제 18장·15도로의 경로 사진 범위는 같은 CCTV의 다른 도로 사진을 섞지 않는다",t=>{
  const ui=setup(t,{records:demoGroups});
  const roadIds=[...new Set(demoLinks.map(link=>link.road_id))];
  assert.equal(roadIds.length,15);
  assert.equal(demoLinks.length,18);
  const displayed=[];
  // 같은 도로를 양 끝의 두 CCTV가 비출 수 있어(§458) 경로 목록처럼 지점별로 그 지점의 사진만 넘긴다.
  const scopes=roadIds.flatMap(roadId=>{
    const roadUrls=demoLinks.filter(link=>link.road_id===roadId).map(link=>link.photo_url);
    return demoGroups.filter(item=>item.photos.some(photo=>roadUrls.includes(photo.url)))
      .map(group=>({group,photoUrls:group.photos.filter(photo=>roadUrls.includes(photo.url)).map(photo=>photo.url)}));
  });
  for(const {group,photoUrls} of scopes){
    const ordered=group.photos.filter(photo=>photoUrls.includes(photo.url));
    const context={spec:{id:"m-cctv"},properties:{cctv_site_id:group.siteId}};
    assert.equal(ui.viewer.open(context,{photoUrls,scopeLabel:"추천 경로 · 이 CCTV의 연결 사진만"}),true);
    assert.equal(ui.find(".cctv-photo-scope").textContent,"추천 경로 · 이 CCTV의 연결 사진만");
    assert.equal(ui.find(".cctv-photo-scope").hidden,false);
    const selected=()=>ui.find(".cctv-photo-image").src;
    const expected=photo=>new URL(photo.url,ui.w.location.href).href;
    const select=ui.find("select");
    assert.equal(select.options.length,ordered.length);
    assert.deepEqual([...select.options].map(option=>option.textContent),ordered.map((photo,index)=>
      `사진 ${index+1} · ${group.label} · ${photo.label}`));
    for(let index=0;index<ordered.length;index++){
      select.value=String(index);
      select.dispatchEvent(new ui.w.Event("change"));
      assert.equal(selected(),expected(ordered[index]));
      assert.equal(ui.find(".cctv-photo-count").textContent,`사진 ${index+1} / ${ordered.length}`);
      displayed.push(selected());
    }
    // 마지막 사진에서 처음으로 돌아갈 때도 전체 갤러리로 빠져나가지 않는다.
    ui.find(".cctv-photo-info-toggle").dispatchEvent(new ui.w.KeyboardEvent("keydown",{
      key:"ArrowRight",bubbles:true,cancelable:true,
    }));
    assert.equal(selected(),expected(ordered[0]));
    if(ordered.length > 1){
      ui.find('[data-photo-step="1"]').click();
      assert.equal(selected(),expected(ordered[1]));
      ui.find('[data-photo-step="1"]').click();
      assert.equal(selected(),expected(ordered[0]));
      ui.find('[data-photo-step="-1"]').click();
      assert.equal(selected(),expected(ordered[0]));
    } else {
      assert.equal(ui.find('[data-photo-step="1"]').hidden,true);
      assert.equal(ui.find(".cctv-photo-navigation").hidden,true);
    }
    for(const photo of group.photos.filter(photo=>!photoUrls.includes(photo.url)))
      assert.ok(!select.textContent.includes(photo.label),"같은 지점의 다른 도로 사진은 선택 목록에서 제외한다");
  }
  assert.equal(new Set(displayed).size,18,"실제 18장 모두 각 연결 도로의 범위에서 확인한다");
});

test("경로 사진을 바꾼 뒤 기본 마커를 열면 그 CCTV의 전체 사진을 복원하고 범위 안내를 지운다",t=>{
  const ui=setup(t,{records:demoGroups});
  const group=demoGroups[1],context={spec:{id:"m-cctv"},properties:{cctv_site_id:group.siteId}};
  const north=demoLinks.filter(link=>link.road_id==="DM-193322-283550-1GLE").map(link=>link.photo_url);
  const south=demoLinks.filter(link=>link.road_id==="DM-193315-283468-1GLE").map(link=>link.photo_url);
  ui.viewer.open(context,{photoUrls:north,scopeLabel:"추천 경로"});
  const oldImage=ui.find(".cctv-photo-image");
  ui.viewer.open(context,{photoUrls:south,scopeLabel:"새 경로"});
  assert.equal(oldImage.isConnected,false);
  assert.equal(ui.find("select").options.length,1);
  assert.equal(ui.find(".cctv-photo-image").src,new URL(south[0],ui.w.location.href).href);
  oldImage.dispatchEvent(new ui.w.Event("load"));
  assert.equal(ui.find(".cctv-photo-image").src,new URL(south[0],ui.w.location.href).href);
  assert.equal(ui.open(group.siteId),true);
  assert.equal(ui.find("select").options.length,group.photos.length,"지도 마커는 그 CCTV의 사진만 넘긴다(#409)");
  assert.equal(ui.find(".cctv-photo-image").src,new URL(group.photos[0].url,ui.w.location.href).href);
  assert.equal(ui.find(".cctv-photo-count").textContent,`사진 1 / ${group.photos.length}`);
  assert.equal(ui.find(".cctv-photo-scope").hidden,true);
  assert.equal(ui.find(".cctv-photo-scope").textContent,"");
});

test("빈 경로 사진 범위·다른 CCTV 사진은 fallback하지 않고 닫힌 상태를 유지한다",t=>{
  const closed=[];
  const ui=setup(t,{records:demoGroups,onClose:group=>closed.push(group.siteId)});
  const group=demoGroups[1],context={spec:{id:"m-cctv"},properties:{cctv_site_id:group.siteId}};
  for(const photoUrls of [[],["./unregistered.jpg"],[demoGroups[0].photos[0].url]]){
    assert.equal(ui.viewer.open(context,{photoUrls,scopeLabel:"추천 경로"}),false);
    assert.equal(ui.find("dialog").open,false);
    assert.equal(ui.find(".cctv-photo-image"),null);
  }
  const scope='<img src=x onerror="alert(1)">';
  ui.viewer.open(context,{photoUrls:[group.photos[0].url],scopeLabel:scope});
  assert.equal(ui.find(".cctv-photo-scope").textContent,scope);
  assert.equal(ui.find(".cctv-photo-scope").querySelector("*"),null);
  ui.viewer.close();
  assert.equal(ui.find("dialog").open,false);
  assert.equal(ui.find(".cctv-photo-scope").hidden,true);
  assert.equal(ui.find(".cctv-photo-scope").textContent,"");
  assert.deepEqual(closed,[group.siteId]);
  ui.viewer.close();
  assert.deepEqual(closed,[group.siteId],"중복 닫기는 지점 해제를 중복 통지하지 않는다");
});

test("빈 경로 CCTV에 저장한 사진을 바로 표시하고 다른 지점과 범위 밖 사진은 섞지 않는다",t=>{
  const ui=setup(t,{management:{onSave:async()=>({ok:true})}});
  const context={spec:{id:"m-cctv"},properties:{cctv_site_id:siteB}};
  assert.equal(ui.viewer.open(context,{photoUrls:[],scopeLabel:"추천 경로 · 연결 사진 없음"}),true);
  assert.equal(ui.find(".cctv-photo-image"),null);
  const added={photoId:"saved-b",url:"./saved-b.jpg",label:"새 남쪽"};
  const other={photoId:"saved-a",url:"./saved-a.jpg",label:"다른 지점"};
  const refreshed=[{...groups[0],photos:[...groups[0].photos,other]},
    {...groups[1],photos:[{photoId:"unrelated-b",url:"./unrelated-b.jpg",label:"다른 도로"},added]}];
  ui.viewer.updateGroups(refreshed,{preferredPhotoId:other.photoId,siteId:siteA});
  assert.equal(ui.find(".cctv-photo-image"),null,"다른 지점의 저장은 빈 범위를 넓히지 않는다");
  ui.viewer.updateGroups(refreshed,{preferredPhotoId:added.photoId,siteId:siteB});
  assert.equal(ui.viewer.getSelection().photo.photoId,added.photoId);
  assert.equal(ui.find(".cctv-photo-image").src,"http://localhost:8000/saved-b.jpg");
  assert.equal(ui.find(".cctv-photo-navigation select").options.length,1,"저장한 사진만 추가하고 기존의 다른 도로 사진은 제외한다");
  ui.viewer.updateGroups(refreshed);
  assert.equal(ui.viewer.getSelection().photo.photoId,added.photoId,"후속 목록 조회에도 새 사진을 유지한다");
  ui.find('[data-photo-step="1"]').click();
  assert.equal(ui.viewer.getSelection().photo.photoId,added.photoId,"다른 CCTV 사진으로 넘어가지 않는다");
  ui.viewer.open(context,{photoUrls:[]});
  assert.equal(ui.find(".cctv-photo-image"),null,"다른 빈 경로를 열면 이전 저장 사진 범위를 재사용하지 않는다");
});

test("범위를 지정한 사진창에 저장하면 원래 사진과 새 사진만 유지한다",t=>{
  const ui=setup(t,{management:{onSave:async()=>({ok:true})}});
  const context={spec:{id:"m-cctv"},properties:{cctv_site_id:siteA}};
  ui.viewer.open(context,{photoUrls:[groups[0].photos[0].url]});
  const added={photoId:"saved-a",url:"./saved-a.jpg",label:"새 동쪽"};
  ui.viewer.updateGroups([{...groups[0],photos:[...groups[0].photos,added]},groups[1]],
    {preferredPhotoId:added.photoId,siteId:siteA});
  assert.equal(ui.find(".cctv-photo-navigation select").options.length,2);
  assert.equal(ui.viewer.getSelection().photo.photoId,added.photoId);
  ui.find('[data-photo-step="1"]').click();
  assert.equal(ui.viewer.getSelection().photo.url,groups[0].photos[0].url);
  ui.find('[data-photo-step="1"]').click();
  assert.equal(ui.viewer.getSelection().photo.photoId,added.photoId,"원래 제외된 남쪽 사진은 계속 제외한다");
});

const flushPhotoSource = async () => {for(let i=0;i<6;i++)await Promise.resolve();};
function sharedPhotoRecords(){
  return [{...groups[0],photos:[{...groups[0].photos[0],photoId:"shared-north",version:1,
    url:"/api/photos/shared-north/content?version=1",shared:true,dataset:"simulation"}]}];
}

test("목록에서 연 공유 사진은 같은 사진의 새 버전·촬영 시각을 표시하고 범위 밖 사진은 제외한다",async t=>{
  let rows=["north","south"].map(photo_id=>({photo_id,camera_id:siteA,road_segment_id:"road-a",version:1,
    label:photo_id,source_kind:"field_photo",captured_at:"2026-11-06T00:00:00Z"}));
  const api=createCctvPhotoApi({dataset:"real",storage:null,request:async()=>({items:rows,next_cursor:null})});
  t.after(()=>api.destroy());
  const list=async()=>[{...groups[0],photos:await api.list(siteA)},groups[1]];
  const records=await list(),first=records[0].photos[0];
  const ui=setup(t,{records,management:{onSave(){},resolvePhotoSource:async photo=>({url:`blob:test-${photo.photoId}-v${photo.version}`})}});
  ui.viewer.open({spec:{id:"m-cctv"},properties:{cctv_site_id:siteA}},{photoUrls:[first.url]});
  await flushPhotoSource();ui.imageEvent("load");
  const timestamp=ui.find(".cctv-photo-timestamp");
  assert.equal(timestamp.textContent,"촬영 시각 2026-11-06 09:00:00 (KST)");
  rows=[rows[1],{...rows[0],version:2,captured_at:"2026-11-06T01:00:00Z"}];
  const next=await list(),updated=next[0].photos[1];
  assert.notEqual(first.url,updated.url);
  ui.viewer.updateGroups(next);await flushPhotoSource();
  assert.equal(ui.viewer.getSelection().photo,updated);
  assert.equal(ui.find(".cctv-photo-count").textContent,"사진 1 / 1");
  assert.equal(ui.find(".cctv-photo-image").src,"blob:test-north-v2");
  ui.imageEvent("load");assert.equal(timestamp.textContent,"촬영 시각 2026-11-06 10:00:00 (KST)");

  for(const change of [{roadId:"road-b"},{captureContextId:"other-report",captureRequestId:"other-round"},{dataset:"simulation"},{local:true}]){
    ui.viewer.updateGroups([{...next[0],photos:[{...updated,...change}]}]);
    assert.equal(ui.viewer.getSelection().photo,null,"같은 ID도 다른 범위의 사진이면 제외한다");
  }
  ui.viewer.updateGroups([{...groups[0],photos:[]},{...groups[1],photos:[{...updated,siteId:siteB}]}]);
  assert.equal(ui.find(".cctv-photo-count").textContent,"사진 0장","다른 CCTV에 있는 같은 ID로 채우지 않는다");
  rows=rows.filter(row=>row.photo_id!=="north");
  ui.viewer.updateGroups(await list());
  assert.equal(ui.find(".cctv-photo-image"),null,"선택한 사진이 삭제되면 목록 밖의 남쪽 사진으로 대체하지 않는다");
  assert.equal(timestamp.textContent,"촬영 시각 미확인");
});

test("공개 URL로 먼저 연 사진도 API 목록이 도착한 뒤에는 처음 확인한 도로 안에서만 버전을 갱신한다",async t=>{
  const original=groups[0].photos[0];
  const ui=setup(t,{management:{onSave(){},resolvePhotoSource:async()=>({url:"blob:test-north"})}});
  ui.viewer.open({spec:{id:"m-cctv"},properties:{cctv_site_id:siteA}},{photoUrls:[original.url]});
  const stored={...original,photoId:"north",shared:true,dataset:"real",siteId:siteA,roadId:"road-a",version:1,
    url:"/api/v1/photos/north/content?version=1",sourcePhotoRef:original.url.replace(/^\.\//,"")};
  ui.viewer.updateGroups([{...groups[0],photos:[stored]}]);await flushPhotoSource();
  assert.equal(ui.viewer.getSelection().photo,stored);
  const moved={...stored,roadId:"road-b",version:2,url:"/api/v1/photos/north/content?version=2"};
  ui.viewer.updateGroups([{...groups[0],photos:[moved]}]);await flushPhotoSource();
  assert.equal(ui.viewer.getSelection().photo,null,"같은 공개 원본을 가리켜도 도로가 달라지면 이전 범위에서 제외한다");
});

test("사진창은 사진 API의 실제 촬영 시각만 한국 시간으로 바꾸고, 사진이 없거나 시각이 불명확하면 미확인으로 표시한다",async t=>{
  const north={photo_id:"north",camera_id:siteA,road_segment_id:"road-a",version:1,
    label:"북쪽",source_kind:"field_photo",captured_at:"2026-10-31T15:00:01.123456Z",captured_date:"2026-10-31",
    received_at:"2026-11-03T12:34:56Z",analysis:{status:"queued"}};
  const api=createCctvPhotoApi({dataset:"real",storage:null,request:async()=>({items:[
    north,{...north,photo_id:"south",label:"남쪽",captured_at:null},
  ],next_cursor:null})});
  t.after(()=>api.destroy());
  const records=[{...groups[0],photos:await api.list(siteA)},groups[1]];
  const ui=setup(t,{records,management:{onSave:async()=>({ok:true}),resolvePhotoSource:async photo=>({url:`blob:test-${photo.photoId}`})}});
  ui.open();await flushPhotoSource();
  const label=ui.find(".cctv-photo-status-row .cctv-photo-timestamp"),unknown="촬영 시각 미확인";
  assert.equal(ui.find(".cctv-photo-stage .cctv-photo-timestamp"),null,"촬영 시각을 사진 위에 겹치지 않는다(2026-11-13)");
  assert.equal(ui.find(".cctv-photo-info").hidden,true);
  assert.equal(label.textContent,unknown,"보이기 전에는 이전 사진의 시각을 표시하지 않는다");
  ui.imageEvent("load");
  assert.equal(label.textContent,"촬영 시각 2026-11-01 00:00:01 (KST)");
  const oldImage=ui.find(".cctv-photo-image");
  ui.find('[data-photo-step="1"]').click();await flushPhotoSource();
  assert.equal(label.textContent,unknown);
  ui.imageEvent("load");oldImage.dispatchEvent(new ui.w.Event("load"));
  assert.equal(label.textContent,unknown,"촬영일·수신 시각·이전 사진 시각으로 대체하지 않는다");
  for(const value of ["2026-10-31","2026-10-31T07:30:00","2026-02-30T07:30:00Z","invalid"]){
    records[0].photos[1].capturedTimestamp=value;
    ui.viewer.updateGroups(records);
    assert.equal(label.textContent,unknown);
  }
  ui.open(siteB);
  assert.equal(label.textContent,unknown);
});

test("같은 공유 사진 목록을 반복 조회하거나 새 사진이 추가돼도 현재 사진·확대를 유지한다",async t=>{
  const records=sharedPhotoRecords();
  let loads=0,releases=0;
  const ui=setup(t,{records,management:{onSave:async()=>({ok:true}),resolvePhotoSource:async()=>{
    loads++;return {url:`blob:http://localhost:8000/shared-${loads}`,release(){releases++;}};
  }}});
  ui.open();await flushPhotoSource();
  const image=ui.find(".cctv-photo-image");
  Object.defineProperties(image,{naturalWidth:{value:1200},naturalHeight:{value:1600}});
  ui.find(".cctv-photo-stage").getBoundingClientRect=()=>({left:0,top:0,width:800,height:600});
  ui.imageEvent("load");ui.find('[data-photo-zoom="in"]').click();
  ui.find(".cctv-photo-info-toggle").click();
  for(let i=0;i<3;i++){
    ui.viewer.updateGroups(structuredClone(records));await flushPhotoSource();
    assert.equal(ui.find(".cctv-photo-image"),image,"동일 목록 조회는 기존 이미지 요소를 보존한다");
    assert.equal(image.hidden,false);
    assert.equal(ui.find(".cctv-photo-message").hidden,true);
    assert.equal(ui.find(".cctv-photo-zoom-value").textContent,"125%");
    assert.equal(ui.find(".cctv-photo-info").hidden,false);
  }
  const next=structuredClone(records);
  next[0].photos.unshift({...next[0].photos[0],photoId:"new-photo",url:"/api/photos/new-photo/content"});
  ui.viewer.updateGroups(next);await flushPhotoSource();
  assert.equal(ui.viewer.getSelection().photo.photoId,"shared-north","새 사진이 먼저 와도 현재 선택은 유지한다");
  assert.equal(ui.find(".cctv-photo-count").textContent,"사진 2 / 2");
  assert.equal(ui.find(".cctv-photo-image"),image);
  assert.equal(ui.find(".cctv-photo-zoom-value").textContent,"125%");
  assert.equal(loads,1,"표시 중인 원본은 한 번만 요청한다");
  assert.equal(releases,0,"사용 중인 blob을 해제하지 않는다");
});

test("사진 설명과 촬영 시각만 바뀌면 정보와 대체 문구를 갱신하고 이미지는 유지한다",async t=>{
  const records=sharedPhotoRecords();
  let loads=0;
  const ui=setup(t,{records,management:{onSave:async()=>({ok:true}),resolvePhotoSource:async()=>{
    loads++;return {url:"blob:http://localhost:8000/shared-north"};
  }}});
  ui.open();await flushPhotoSource();ui.imageEvent("load");
  const image=ui.find(".cctv-photo-image"),next=structuredClone(records);
  next[0].label="변경된 지점 설명";
  next[0].photos[0].label="변경된 북동쪽";
  next[0].photos[0].capturedAt="2026-10-27 15:30";
  next[0].photos[0].capturedTimestamp="2026-10-27T15:30:00+09:00";
  ui.viewer.updateGroups(next);await flushPhotoSource();
  assert.equal(ui.find(".cctv-photo-image"),image);
  assert.equal(loads,1);
  assert.equal(image.hidden,false);
  assert.equal(ui.find(".cctv-photo-site").textContent,"변경된 지점 설명");
  assert.equal(ui.find(".cctv-photo-direction").textContent,"변경된 북동쪽");
  assert.equal(ui.find(".cctv-photo-captured").textContent,"2026-10-27 15:30");
  assert.equal(ui.find(".cctv-photo-timestamp").textContent,"촬영 시각 2026-10-27 15:30:00 (KST)");
  assert.match(image.alt,/변경된 지점 설명.*변경된 북동쪽/);
});

for(const [field,value] of [["version",2],["url","/api/photos/replaced/content"],["photoId","replacement"],["dataset","real"]]){
  test(`공유 사진 ${field}가 달라지면 새 원본을 불러오고 이전 원본을 해제한다`,async t=>{
    const records=sharedPhotoRecords();
    let loads=0,releases=0;
    const ui=setup(t,{records,management:{onSave:async()=>({ok:true}),resolvePhotoSource:async()=>{
      loads++;return {url:`blob:http://localhost:8000/revision-${loads}`,release(){releases++;}};
    }}});
    ui.open();await flushPhotoSource();ui.imageEvent("load");
    const oldImage=ui.find(".cctv-photo-image"),next=structuredClone(records);
    next[0].photos[0][field]=value;
    ui.viewer.updateGroups(next);await flushPhotoSource();
    const image=ui.find(".cctv-photo-image");
    assert.notEqual(image,oldImage);
    assert.equal(oldImage.isConnected,false);
    assert.equal(loads,2);
    assert.equal(releases,1);
    assert.equal(image.src,"blob:http://localhost:8000/revision-2");
    ui.imageEvent("load");assert.equal(image.hidden,false);
  });
}

test("공유 사진 원본을 기다리는 동안 같은 목록이 와도 중복 요청 없이 완료 사진을 표시한다",async t=>{
  const records=sharedPhotoRecords();
  let loads=0,finish;
  const pending=new Promise(resolve=>{finish=resolve;});
  const ui=setup(t,{records,management:{onSave:async()=>({ok:true}),resolvePhotoSource:()=>{loads++;return pending;}}});
  ui.open();await flushPhotoSource();
  for(let i=0;i<3;i++){ui.viewer.updateGroups(structuredClone(records));await flushPhotoSource();}
  assert.equal(loads,1);
  finish({url:"blob:http://localhost:8000/pending-photo"});await flushPhotoSource();
  const image=ui.find(".cctv-photo-image");
  assert.equal(image.src,"blob:http://localhost:8000/pending-photo");
  ui.viewer.updateGroups(structuredClone(records));await flushPhotoSource();
  assert.equal(ui.find(".cctv-photo-image"),image,"브라우저의 이미지 load 대기 중에도 교체하지 않는다");
  ui.imageEvent("load");
  assert.equal(image.hidden,false);
  assert.equal(ui.find(".cctv-photo-message").hidden,true);
  assert.equal(loads,1);
});

for(const failure of ["source","image"]){
  test(`공유 사진 ${failure} 실패 뒤 같은 목록 갱신으로 다시 불러올 수 있다`,async t=>{
    const records=sharedPhotoRecords();
    let loads=0;
    const ui=setup(t,{records,management:{onSave:async()=>({ok:true}),resolvePhotoSource:async()=>{
      loads++;
      if(failure==="source" && loads===1)throw new Error("원본 조회 실패");
      return {url:`blob:http://localhost:8000/retry-${loads}`};
    }}});
    records[0].photos[0].capturedTimestamp="2026-10-28T00:01:02Z";
    ui.open();await flushPhotoSource();
    if(failure==="image"){ui.imageEvent("load");ui.imageEvent("error");}
    assert.equal(ui.find(".cctv-photo-timestamp").textContent,"촬영 시각 미확인");
    assert.equal(ui.find(".cctv-photo-message").hidden,false);
    ui.viewer.updateGroups(structuredClone(records));await flushPhotoSource();
    assert.equal(loads,2,"실패를 동일 사진 캐시로 간주하지 않고 재시도한다");
    assert.equal(ui.find(".cctv-photo-image").src,"blob:http://localhost:8000/retry-2");
    ui.imageEvent("load");
    assert.equal(ui.find(".cctv-photo-timestamp").textContent,"촬영 시각 2026-10-28 09:01:02 (KST)");
    assert.equal(ui.find(".cctv-photo-image").hidden,false);
    assert.equal(ui.find(".cctv-photo-message").hidden,true);
  });
}

test("공개 사진도 같은 주소의 목록 갱신에서는 기존 이미지와 표시 상태를 유지한다",t=>{
  const ui=setup(t);ui.open();ui.imageEvent("load");
  const image=ui.find(".cctv-photo-image");
  for(let i=0;i<3;i++)ui.viewer.updateGroups(structuredClone(groups));
  assert.equal(ui.find(".cctv-photo-image"),image);
  assert.equal(image.hidden,false);
  assert.equal(ui.find(".cctv-photo-message").hidden,true);
});

test("공유 사진을 닫고 다시 열면 해제한 blob 대신 새 원본을 사용한다",async t=>{
  const records=sharedPhotoRecords(),released=[];
  let loads=0;
  const ui=setup(t,{records,management:{onSave:async()=>({ok:true}),resolvePhotoSource:async()=>{
    const id=++loads;return {url:`blob:http://localhost:8000/open-${id}`,release(){released.push(id);}};
  }}});
  ui.open();await flushPhotoSource();ui.imageEvent("load");
  const first=ui.find(".cctv-photo-image");
  ui.viewer.close();
  assert.deepEqual(released,[1]);
  ui.viewer.updateGroups(structuredClone(records));await flushPhotoSource();
  assert.equal(loads,1,"닫힌 창의 목록 갱신은 사진을 불러오지 않는다");
  ui.open();await flushPhotoSource();
  assert.equal(loads,2);
  assert.notEqual(ui.find(".cctv-photo-image"),first);
  assert.equal(ui.find(".cctv-photo-image").src,"blob:http://localhost:8000/open-2");
  assert.deepEqual(released,[1]);
});

test("새 사진 버전으로 바뀐 뒤 도착한 이전 원본은 해제하고 최신 사진을 유지한다",async t=>{
  const records=sharedPhotoRecords(),requests=[],released=[];
  records[0].photos[0].capturedTimestamp="2026-10-27T01:00:00Z";
  const ui=setup(t,{records,management:{onSave:async()=>({ok:true}),resolvePhotoSource:photo=>
    new Promise(resolve=>requests.push({version:photo.version,resolve}))}});
  ui.open();await flushPhotoSource();
  const next=structuredClone(records);next[0].photos[0].version=2;
  next[0].photos[0].capturedTimestamp="2026-10-28T02:00:00Z";
  ui.viewer.updateGroups(next);await flushPhotoSource();
  assert.deepEqual(requests.map(request=>request.version),[1,2]);
  requests[1].resolve({url:"blob:http://localhost:8000/current",release(){released.push(2);}});
  await flushPhotoSource();ui.imageEvent("load");
  const image=ui.find(".cctv-photo-image");
  requests[0].resolve({url:"blob:http://localhost:8000/outdated",release(){released.push(1);}});
  await flushPhotoSource();
  assert.equal(ui.find(".cctv-photo-image"),image);
  assert.equal(image.src,"blob:http://localhost:8000/current");
  assert.equal(ui.find(".cctv-photo-timestamp").textContent,"촬영 시각 2026-10-28 11:00:00 (KST)");
  assert.equal(image.hidden,false);
  assert.deepEqual(released,[1]);
  ui.viewer.close();assert.deepEqual(released,[1,2]);
});

test("닫힌 사진창의 늦은 원본 응답은 표시하지 않고 해제한다",async t=>{
  const records=sharedPhotoRecords();
  let finish,released=0;
  const ui=setup(t,{records,management:{onSave:async()=>({ok:true}),resolvePhotoSource:()=>
    new Promise(resolve=>{finish=resolve;})}});
  ui.open();await flushPhotoSource();ui.viewer.close();
  finish({url:"blob:http://localhost:8000/closed",release(){released++;}});await flushPhotoSource();
  assert.equal(ui.find("dialog").open,false);
  assert.equal(ui.find(".cctv-photo-image"),null);
  assert.equal(released,1);
});

test("분석 보기의 같은 목록은 진행 중 근거 조회를 유지하고 분석 결과가 바뀔 때만 다시 조회한다",async t=>{
  const records=sharedPhotoRecords(),evidence=[];
  records[0].photos[0].dataset="simulation";
  records[0].photos[0].analysis={status:"running"};
  t.mock.method(globalThis,"fetch",()=>assert.fail("구형 근거 API 호출 금지"));
  let loads=0;
  const ui=setup(t,{records,analysis:true,management:{onSave:async()=>({ok:true}),loadSegmentation:()=>new Promise((_,reject)=>evidence.push(reject)),resolvePhotoSource:async()=>
    ({url:`blob:http://localhost:8000/analysis-${++loads}`})}});
  ui.open();await flushPhotoSource();ui.imageEvent("load");
  ui.find('[data-evidence="segformer"]').click();await flushPhotoSource();
  const pendingImage=ui.find(".cctv-photo-image");
  for(let i=0;i<3;i++){ui.viewer.updateGroups(structuredClone(records));await flushPhotoSource();}
  assert.equal(ui.find(".cctv-photo-image"),pendingImage);
  assert.equal(loads,2,"원본 보기와 분석 보기에 각각 한 번만 요청한다");
  assert.equal(evidence.length,1,"주기 갱신으로 분석 근거 조회를 중복하지 않는다");
  const next=structuredClone(records);next[0].photos[0].analysis={status:"succeeded"};
  ui.viewer.updateGroups(next);await flushPhotoSource();
  const updatedImage=ui.find(".cctv-photo-image");
  assert.notEqual(updatedImage,pendingImage);
  assert.equal(evidence.length,2,"새 분석 결과는 다시 조회한다");
  evidence[1](new Error("그림 없음"));await flushPhotoSource();
  assert.equal(updatedImage.src,"blob:http://localhost:8000/analysis-3","근거 조회 실패는 최신 원본으로 돌아간다");
  evidence[0](new Error("이전 응답"));await flushPhotoSource();
  assert.equal(ui.find(".cctv-photo-image"),updatedImage,"이전 분석 응답이 현재 이미지를 덮지 않는다");
  assert.equal(updatedImage.src,"blob:http://localhost:8000/analysis-3");
  ui.find('[data-evidence="original"]').click();await flushPhotoSource();
  assert.equal(ui.find(".cctv-photo-image").src,"blob:http://localhost:8000/analysis-4");
  assert.equal(evidence.length,2,"원본 보기로 돌아가면 분석 근거를 조회하지 않는다");
});

test("simulation 공유 사진의 분석 보기는 저장 근거 조회기만 쓰고 사진을 바꾸면 늦은 결과를 버린다",async t=>{
  const records=sharedPhotoRecords();
  records[0].photos.push({...records[0].photos[0],photoId:"shared-south",label:"남쪽",url:"/api/photos/shared-south/content?version=1"});
  t.mock.method(globalThis,"fetch",()=>assert.fail("공유 사진은 로컬 분석 서버를 부르지 않는다"));
  const calls=[];
  const ui=setup(t,{records,analysis:true,sharedEvidence:(photo,source,mode)=>new Promise(resolve=>calls.push({photo,source,mode,resolve})),
    management:{onSave:async()=>({ok:true}),resolvePhotoSource:async photo=>({url:`blob:http://localhost:8000/${photo.photoId}`})}});
  ui.open();await flushPhotoSource();
  ui.find('[data-evidence="segformer"]').click();await flushPhotoSource();
  assert.deepEqual(calls.map(call=>[call.photo.photoId,call.source,call.mode]),
    [["shared-north","blob:http://localhost:8000/shared-north","segformer"]]);
  // 결과가 오기 전에 다음 사진으로 바꾼다. 같은 보기로 새 사진의 저장 근거만 조회한다.
  ui.find('[data-photo-step="1"]').click();await flushPhotoSource();
  assert.deepEqual(calls.map(call=>call.photo.photoId),["shared-north","shared-south"]);
  const image=ui.find(".cctv-photo-image");
  calls[0].resolve({url:"data:image/png;base64,bm9ydGg=",caption:"북쪽 그림"});await flushPhotoSource();
  assert.equal(ui.find(".cctv-photo-image"),image);
  assert.notEqual(image.src,"data:image/png;base64,bm9ydGg=","이전 사진의 분석 그림을 겹쳐 그리지 않는다");
  calls[1].resolve({url:null,caption:"재분석 필요 · 이 사진에 연결된 저장 분석 결과가 없습니다."});await flushPhotoSource();
  assert.equal(image.src,"blob:http://localhost:8000/shared-south","그릴 근거가 없으면 원본을 표시한다");
  assert.equal(ui.find(".photo-evidence-caption").textContent,"재분석 필요 · 이 사진에 연결된 저장 분석 결과가 없습니다.");
});

for(const dataset of [undefined,"real"]){
test(`${dataset ?? "기본 현장"} 사진은 분석 탭 없이 원본을 표시하고 숨긴 탭으로 분석을 요청하지 않는다`,t=>{
  const records=structuredClone(groups);
  records[0].photos[0].dataset=dataset;
  t.mock.method(globalThis,"fetch",()=>assert.fail("real 사진에서 분석 그림을 요청하면 안 된다"));
  const ui=setup(t,{records,analysis:true,sharedEvidence:()=>assert.fail("real 사진에서 저장 분석 근거를 조회하면 안 된다")});
  assert.equal(ui.find("dialog").classList.contains("has-photo-tools"),true,"사진을 열기 전부터 관제 사진창 크기를 정한다");
  ui.open();
  assert.equal(ui.find("dialog").classList.contains("has-photo-tools"),true,"분석 탭을 숨겨도 관제 사진창 크기는 유지한다");
  const image=ui.find(".cctv-photo-image");
  assert.equal(image.src,"http://localhost:8000/assets/demo/cctv/north.jpg");
  assert.equal(ui.find("dialog").classList.contains("has-analysis"),false);
  assert.equal(ui.find(".photo-evidence-controls").hidden,true,"빈 분석 보기 줄도 숨긴다");
  assert.equal(ui.find(".photo-evidence-caption").hidden,true);
  assert.equal(ui.find('[data-evidence="dacup"]'),null,"DaCUP 탭은 숨겨 두지 않고 사용자 화면에서 제거한다");
  for(const button of document.querySelectorAll("[data-evidence]")){
    assert.equal(button.hidden,true);button.click();
  }
  assert.equal(ui.find(".cctv-photo-image"),image,"숨긴 탭 클릭은 원본을 다시 불러오지도 않는다");
});
}

test("simulation 분석 중 real로 바뀌면 원본으로 돌아가고 늦은 분석 응답을 무시한다",async t=>{
  const records=sharedPhotoRecords(),evidence=[];
  records[0].photos[0].dataset="simulation";
  t.mock.method(globalThis,"fetch",()=>new Promise(resolve=>evidence.push(resolve)));
  const ui=setup(t,{records,analysis:true,management:{onSave:async()=>({ok:true}),resolvePhotoSource:async()=>
    ({url:"blob:http://localhost:8000/dataset-photo"})}});
  assert.equal(ui.find("dialog").classList.contains("has-photo-tools"),true);
  ui.open();await flushPhotoSource();
  for(const button of document.querySelectorAll("[data-evidence]"))assert.equal(button.hidden,false);
  ui.find('[data-evidence="measurement"]').click();await flushPhotoSource();
  assert.equal(evidence.length,1);
  const real=structuredClone(records);real[0].photos[0].dataset="real";
  ui.viewer.updateGroups(real);await flushPhotoSource();
  assert.equal(ui.find("dialog").classList.contains("has-photo-tools"),true,"real 갱신으로 사진창을 축소하지 않는다");
  const image=ui.find(".cctv-photo-image");
  assert.equal(image.src,"blob:http://localhost:8000/dataset-photo");
  assert.equal(ui.find("dialog").classList.contains("has-analysis"),false);
  assert.equal(ui.find(".photo-evidence-caption").hidden,true);
  assert.equal(ui.find('[data-photo-manage="analyze"]'),null,"AI 다시 분석 버튼은 두지 않는다(2026-10-29 제거)");
  assert.equal(ui.find(".photo-evidence-controls").hidden,true,"real 사진은 분석 보기 줄을 숨긴다");
  evidence[0]({ok:false});await flushPhotoSource();
  assert.equal(ui.find(".cctv-photo-image"),image);
  assert.equal(image.src,"blob:http://localhost:8000/dataset-photo");
  assert.equal(ui.find(".photo-evidence-caption").textContent,"");
  ui.viewer.updateGroups(records);await flushPhotoSource();
  assert.equal(ui.find("dialog").classList.contains("has-photo-tools"),true,"simulation 복귀도 같은 사진창 크기를 유지한다");
  assert.equal(ui.find("dialog").classList.contains("has-analysis"),true);
  assert.equal(ui.find('[data-evidence="measurement"]').hidden,false);
  assert.equal(ui.find('[data-evidence="original"]').getAttribute("aria-pressed"),"true");
  assert.equal(evidence.length,1,"simulation으로 돌아와도 원본부터 표시한다");
});

test("사진 범위를 빈 목록으로 갱신하면 창은 유지하고 늦은 이전 원본을 버린 뒤 새 촬영을 표시한다",async t=>{
  const records=sharedPhotoRecords(),pending=[],released=[];
  const ui=setup(t,{records,management:{onSave:async()=>({ok:true}),resolvePhotoSource:photo=>
    new Promise(resolve=>pending.push({id:photo.photoId,resolve}))}});
  ui.open();await flushPhotoSource();
  ui.viewer.updateGroups(records,{photoUrls:[]});
  assert.equal(ui.find("dialog").open,true);assert.equal(ui.find(".cctv-photo-image"),null);
  pending[0].resolve({url:"blob:http://localhost:8000/previous-round",release:()=>released.push("previous")});
  await flushPhotoSource();assert.equal(ui.find(".cctv-photo-image"),null);assert.deepEqual(released,["previous"]);
  const next=structuredClone(records),photo=next[0].photos[0];
  photo.photoId="new-round";photo.url="/api/v1/photos/new-round/content?version=1";
  ui.viewer.updateGroups(next,{photoUrls:[photo.url],preferredPhotoId:photo.photoId,siteId:siteA});
  await flushPhotoSource();assert.equal(pending[1].id,"new-round");
  pending[1].resolve({url:"blob:http://localhost:8000/new-round"});await flushPhotoSource();
  assert.equal(ui.find("dialog").open,true);assert.equal(ui.find(".cctv-photo-image").src,"blob:http://localhost:8000/new-round");
});

test("촬영 항목의 분석 상태 변경은 같은 사진의 분석 보기를 갱신하고 재사용 출처를 그대로 표시한다",async t=>{
  const records=sharedPhotoRecords(),photo=records[0].photos[0];
  photo.dataset="simulation";
  photo.captureItem={direction_id:"north",scene_version:"scene-2",captured_at:"2026-10-29T01:00:00Z",analysis_status:"pending"};
  let requests=0;t.mock.method(globalThis,"fetch",async()=>{requests++;return {ok:false};});
  const ui=setup(t,{records,analysis:true,management:{onSave:async()=>({ok:true}),
    resolvePhotoSource:async()=>({url:"blob:http://localhost:8000/capture"})}});
  ui.open();await flushPhotoSource();
  ui.find('[data-evidence="measurement"]').click();await flushPhotoSource();
  assert.equal(requests,1);
  const next=structuredClone(records);
  next[0].photos[0].captureItem={...photo.captureItem,analysis_status:"reused",analysis_photo_id:"prior-analysis-photo"};
  ui.viewer.updateGroups(next);await flushPhotoSource();
  assert.equal(requests,2);
  assert.equal(ui.find(".cctv-photo-captured").textContent,"2026-10-29T01:00:00Z");
  assert.match(ui.find(".cctv-photo-capture-basis").textContent,/가상 촬영 · 방향 north · 장면 scene-2 · 이전 분석 재사용 · 분석 원본 사진 prior-analysis-photo/);
});

test("촬영 회차 사진과 일반 공유 사진 모두 AI 다시 분석 버튼을 두지 않는다(2026-10-29 제거)",async t=>{
  const records=sharedPhotoRecords(),photo=records[0].photos[0],analyses=[];
  photo.dataset="simulation";
  photo.captureItem={direction_id:"north",analysis_status:"reused",analysis_photo_id:"previous-photo"};
  const ui=setup(t,{records,analysis:true,management:{onSave:async()=>({ok:true}),
    analyze:async selected=>{analyses.push(selected.photoId);},
    resolvePhotoSource:async()=>({url:"blob:http://localhost:8000/capture-only"})}});
  ui.open();await flushPhotoSource();
  assert.equal(ui.find('[data-photo-manage="analyze"]'),null);
  assert.equal(ui.find('[data-evidence="measurement"]').hidden,false,"회차 분석 근거 보기는 유지한다");
  const ordinary=structuredClone(records);delete ordinary[0].photos[0].captureItem;
  ordinary[0].photos[0].dataset="real";
  ui.viewer.updateGroups(ordinary);await flushPhotoSource();
  assert.equal(ui.find('[data-photo-manage="analyze"]'),null);
  assert.equal(ui.find(".photo-evidence-controls").hidden,true,"real 사진은 분석 보기 줄도 숨긴다");
  assert.deepEqual(analyses,[],"사진창은 직접 분석을 요청하지 않는다");
});

test("예시 촬영 사진은 분석 그림 탭을 숨기고 강제 클릭으로도 실제 그림 조회를 요청하지 않는다",async t=>{
  const records=sharedPhotoRecords(),photo=records[0].photos[0];
  photo.dataset="simulation";photo.example=true;
  photo.capturedTimestamp="2026-10-28T01:00:00Z";
  let analyses=0;t.mock.method(globalThis,"fetch",()=>assert.fail("예시 사진으로 실제 분석 그림을 요청하면 안 된다"));
  const ui=setup(t,{records,analysis:true,management:{onSave:async()=>({ok:true}),
    analyze:async()=>{analyses++;},resolvePhotoSource:async()=>({url:"blob:http://localhost:8000/example-capture"})}});
  ui.open();await flushPhotoSource();ui.imageEvent("load");
  assert.equal(ui.find(".cctv-photo-timestamp").textContent,"촬영 시각 미확인","예시 요청 시각을 실제 사진 촬영 시각으로 사용하지 않는다");
  assert.equal(ui.find(".photo-evidence-controls").hidden,true);
  assert.equal(ui.find(".photo-evidence-caption").hidden,true);
  for(const button of document.querySelectorAll("[data-evidence]")){
    assert.equal(button.hidden,true);button.click();
    button.hidden=false;button.click();
  }
  assert.equal(ui.find('[data-photo-manage="analyze"]'),null,"AI 다시 분석 버튼은 두지 않는다(2026-10-29 제거)");
  await flushPhotoSource();assert.equal(analyses,0);
  assert.equal(ui.find(".cctv-photo-image").src,"blob:http://localhost:8000/example-capture");
  const actual=structuredClone(records);actual[0].photos[0].example=false;
  ui.viewer.updateGroups(actual);await flushPhotoSource();
  assert.equal(ui.find(".cctv-photo-timestamp").textContent,"촬영 시각 미확인","다른 원본이 표시되기 전에 시각을 붙이지 않는다");
  ui.imageEvent("load");
  assert.equal(ui.find(".cctv-photo-timestamp").textContent,"촬영 시각 2026-10-28 10:00:00 (KST)");
  assert.equal(ui.find(".photo-evidence-controls").hidden,false);
  assert.equal(analyses,0,"사진창은 직접 분석을 요청하지 않는다");
});

test("예시 촬영 사진의 사람 판단은 원본 준비·조회·저장 요청을 만들지 않고 닫힌 뒤에도 차단한다",async t=>{
  const records=sharedPhotoRecords(),photo=records[0].photos[0];photo.example=true;
  const requests=[];
  const review=createPhotoReview({getFeatures:()=>[],pageUrl:()=>"http://localhost:8000/demo.html",
    store:{list:()=>[],subscribe:()=>()=>{},destroy(){}},
    fetchImpl:async url=>{requests.push(url);return {ok:false};}});
  const stateSpy=t.mock.method(review,"getState"),saveSpy=t.mock.method(review,"saveDecision"),
    revokeSpy=t.mock.method(review,"revoke");
  review.setPhotos(records);review.setRoadLinks([{photo_url:photo.url,road_id:"road-a"}]);
  review.setVehicle({id:"vehicle-a",width:2.5,required:3,label:"합성 차량"});
  let resolveSource;
  const ui=setup(t,{records,review,getPhotoRoad:()=>({status:"ready",roadId:"road-a"}),
    management:{onSave:async()=>({ok:true}),resolvePhotoSource:()=>new Promise(resolve=>{resolveSource=resolve;})}});
  t.after(()=>review.destroy());
  ui.open();await flushPhotoSource();
  const panel=ui.find(".cctv-photo-review-panel"),decisions=ui.find(".cctv-photo-review-decisions");
  assert.equal(panel.hidden,true);assert.equal(decisions.disabled,true);
  assert.equal(ui.find(".cctv-photo-review-reset"),null,"결정 초기화 아이콘은 두지 않는다(2026-10-29 제거)");
  assert.equal(stateSpy.mock.calls.length,0,"원본 로딩 전에도 판단 근거를 조회하지 않는다");
  panel.hidden=false;decisions.disabled=false;
  ui.find('input[value="passable"]').click();ui.find('input[value="passable"]').click();
  ui.find('input[value="impassable"]').dispatchEvent(new ui.w.Event("change",{bubbles:true}));
  ui.viewer.refreshRoadInfo();
  review.setVehicle({id:"vehicle-b",width:2.5,required:3,label:"변경 차량"});
  await flushPhotoSource();
  resolveSource({url:"blob:http://localhost:8000/example-review"});await flushPhotoSource();
  ui.imageEvent("load");ui.imageEvent("error");
  ui.viewer.updateGroups(records,{photoUrls:[]});
  assert.equal(ui.find(".cctv-photo-image"),null);
  ui.viewer.close();
  review.setVehicle({id:"vehicle-c",width:2.5,required:3,label:"닫힌 뒤 차량"});await flushPhotoSource();
  ui.open();await flushPhotoSource();
  const lateSource=resolveSource;let releases=0;ui.viewer.close();
  lateSource({url:"blob:http://localhost:8000/late-example-review",release(){releases++;}});
  await flushPhotoSource();assert.equal(releases,1,"닫은 뒤 도착한 예시 원본은 반환하고 판단을 시작하지 않는다");
  assert.equal(stateSpy.mock.calls.length,0,"이미지 도착·오류·판단 알림·빈 회차·닫힘도 예시 근거를 조회하지 않는다");
  assert.equal(saveSpy.mock.calls.length,0);assert.equal(revokeSpy.mock.calls.length,0);
  assert.deepEqual(requests,[],"합성 photo ID를 실제 원본 검증 API로 보내지 않는다");
  for(const dataset of ["real","simulation"]){
    const actual=structuredClone(records);actual[0].photos[0].example=false;actual[0].photos[0].dataset=dataset;
    review.setPhotos(actual);
    ui.viewer.updateGroups(actual);ui.open();await flushPhotoSource();
    assert.equal(panel.hidden,false,`${dataset} 실제 사진에서는 판단 패널을 복원한다`);
    ui.viewer.close();
  }
  assert.ok(stateSpy.mock.calls.length>0,"실제 사진은 기존 판단 상태 조회를 유지한다");
  assert.equal(requests.length,2,"두 실제 사진 목록은 기존 규칙에 따라 각각 원본을 검증한다");
});

for(const dataset of [undefined,"real","simulation"]){
test(`${dataset ?? "기본 현장"} 사진 전용 뷰어는 관제 사진창 크기를 적용하지 않는다`,t=>{
  const records=structuredClone(groups);
  records[0].photos[0].dataset=dataset;
  const ui=setup(t,{records});
  assert.equal(ui.find("dialog").classList.contains("has-photo-tools"),false);
  ui.open();
  assert.equal(ui.find("dialog").classList.contains("has-photo-tools"),false);
  assert.equal(ui.find("dialog").classList.contains("has-analysis"),false);
  assert.equal(ui.find(".photo-evidence-controls"),null);
  ui.viewer.updateGroups(records);
  assert.equal(ui.find("dialog").classList.contains("has-photo-tools"),false,"사진 목록 갱신도 기존 사진 전용 크기를 보존한다");
});
}

test("초기 선택 사진은 지정 CCTV와 허용된 범위 안에서만 고른다",t=>{
  const records=[groups[0],{...groups[1],photos:[{url:"./other-site.jpg",label:"타 지점"}]}];
  const ui=setup(t,{records});
  const context={spec:{id:"m-cctv"},properties:{cctv_site_id:siteA}};
  const photoUrls=[groups[0].photos[0].url,"./other-site.jpg"];
  for(const preferredPhotoUrl of [groups[0].photos[1].url,"./other-site.jpg"]){
    assert.equal(ui.viewer.open(context,{photoUrls,preferredPhotoUrl}),true);
    assert.equal(ui.viewer.getSelection().photo.url,groups[0].photos[0].url);
  }
});

test("등록된 CCTV만 열고 사이트 ID·파일 선택 UI를 표시하지 않는다",t => {
  const ui = setup(t);
  assert.equal(ui.open("unregistered"),false);
  assert.equal(ui.open(siteA,"m-hyd"),false);
  assert.equal(ui.find("dialog").open,false);
  ui.viewer.init();
  assert.equal(document.querySelectorAll("dialog").length,1);
  assert.equal(ui.open(),true);
  assert.equal(ui.find("dialog").open,true);
  assert.equal(ui.find("dialog").getAttribute("aria-modal"),"false");
  assert.equal(ui.find(".cctv-photo-backdrop"),null,"지도를 가리는 배경 요소가 없다");
  assert.equal(ui.find(".cctv-photo-road").hidden,true,"도로 연결 공급자가 없으면 안내 줄을 숨긴다");
  assert.equal(ui.find(".cctv-photo-locate"),null,"사진 열기·전환으로 위치를 따라가므로 별도 위치 버튼을 두지 않는다");
  assert.equal(ui.find(".cctv-photo-footer").querySelectorAll("button").length,0,"하단은 사진 선택과 개수만 표시한다");
  assert.equal(ui.find(".cctv-photo-stage").querySelectorAll("[data-photo-step]").length,2,"사진 위의 큰 좌우 화살표는 유지한다");
  assert.equal(ui.find("input[type=file]"),null);
  assert.ok(!ui.find("dialog").textContent.includes(siteA));
  assert.match(ui.find("dialog").textContent,/공개용 가림 처리 사진/);
  assert.match(ui.find("dialog").textContent,/실시간 CCTV 영상이 아닙니다/);
  assert.match(ui.find(".cctv-photo-image").src,/^http:\/\/localhost:8000\/assets\/demo\/cctv\/north.jpg$/);
  assert.equal(ui.find(".cctv-photo-image").alt,"합성 골목 입구 · 북쪽 현장 촬영 사진");
  assert.match(ui.find(".cctv-photo-captured").textContent,/2026-09-28 10:00/);
  assert.equal(ui.find(".cctv-photo-site-address").textContent,"검수용 합성 도로 1");
  assert.equal(ui.find(".cctv-photo-site-location").textContent,"35.150240, 126.920150");
  assert.equal(ui.find(".cctv-photo-capture-location").textContent,"35.150290, 126.920180");
  assert.equal(ui.find(".cctv-photo-capture-basis").textContent,"현장 촬영 · GPS 추정 · 오차 약 3.3 m");
  for(const [field,label] of [["site-address","CCTV 주소"],["site-location","CCTV 설치 좌표"],
    ["capture-location","사진 촬영 좌표"],["capture-basis","촬영 위치 근거"],
    ["direction","촬영 방향"],["captured","촬영 시각"]]){
    const value=ui.find(`.cctv-photo-${field}`);
    assert.equal(value.tagName,"DD","값은 항목과 분리된 설명 목록에 표시한다");
    assert.equal(value.previousElementSibling.tagName,"DT");
    assert.equal(value.previousElementSibling.textContent,label);
  }
});

test("연결 도로 안내는 현재 사진마다 바뀌며 도로명을 HTML로 실행하지 않는다",t=>{
  const injected='<img src=x onerror="alert(1)"><script>alert(2)</script>';
  const labels=new Map([[groups[0].photos[0],injected],[groups[0].photos[1],"합성 남쪽 도로"]]);
  const reads=[],changed=[];
  const ui=setup(t,{getPhotoRoad:photo=>{
    reads.push(photo);
    return {status:"ready",label:labels.get(photo)};
  },onPhotoChange:(group,photo)=>changed.push({group,photo})});
  ui.open();
  const road=ui.find(".cctv-photo-road");
  assert.equal(road.closest(".cctv-photo-header"),null,"상단 범례는 제거한다");
  assert.equal(road.closest(".cctv-photo-info"),ui.find(".cctv-photo-info"));
  assert.equal(road.hidden,false);
  assert.equal(road.dataset.roadStatus,"ready");
  assert.equal(road.textContent,`사진 도로 · ${injected}`);
  assert.equal(road.querySelector("*"),null,"도로명은 textContent로만 표시한다");
  assert.match(ui.find(".cctv-photo-info").textContent,/지도 강조는 사진에 연결된 도로 구간이며 실제 CCTV 시야 범위가 아닙니다\./);
  ui.find('[data-photo-step="1"]').click();
  assert.equal(road.textContent,"사진 도로 · 합성 남쪽 도로");
  assert.equal(changed.at(-1).photo,groups[0].photos[1]);
  labels.set(groups[0].photos[1],"갱신된 남쪽 도로");
  ui.viewer.refreshRoadInfo();
  assert.equal(road.textContent,"사진 도로 · 갱신된 남쪽 도로","지연 갱신도 현재 선택된 사진을 조회한다");
  assert.equal(changed.length,2);
  ui.find('[data-photo-step="1"]').click();
  assert.equal(road.textContent,`사진 도로 · ${injected}`,"마지막에서 처음으로 순환해도 현재 사진의 도로를 표시한다");
  assert.deepEqual(reads,[groups[0].photos[0],groups[0].photos[1],groups[0].photos[1],groups[0].photos[0]]);
  assert.equal(changed.length,3);
});

for(const native of [false,true]){
  test(`${native ? "native" : "fallback"} 늦은 도로 정보는 사진·확대·변경 통지를 유지하고 닫기·빈 지점·정리 때 남지 않는다`,t=>{
    let roadInfo={status:"loading"},reads=0;
    const changed=[];
    const ui=setup(t,{native,getPhotoRoad:()=>{reads++;return roadInfo;},
      onPhotoChange:(group,photo)=>changed.push({group,photo})});
    ui.viewer.refreshRoadInfo();
    assert.equal(reads,0,"닫힌 사진창은 도로 정보를 조회하지 않는다");
    ui.open();
    const road=ui.find(".cctv-photo-road"),image=ui.find(".cctv-photo-image");
    assert.equal(road.textContent,"도로 연결 확인 중");
    assert.equal(road.dataset.roadStatus,"loading");
    blankClickFixture(ui);
    ui.find('[data-photo-zoom="in"]').click();
    ui.find(".cctv-photo-info-toggle").click();
    for(const [state,text] of [
      [{status:"ready",label:"뒤늦게 연결된 도로"},"사진 도로 · 뒤늦게 연결된 도로"],
      [{status:"unavailable"},"연결 도로 정보 없음"],
      [{status:"error"},"도로 연결 정보를 불러오지 못했습니다"],
      [null,""],
    ]){
      roadInfo=state;
      ui.viewer.refreshRoadInfo();
      assert.equal(road.textContent,text);
      assert.equal(road.hidden,!text);
      assert.equal(road.dataset.roadStatus,state?.status);
      assert.equal(ui.find(".cctv-photo-image"),image,"도로 정보 갱신으로 사진을 다시 요청하지 않는다");
      assert.equal(ui.find(".cctv-photo-zoom-value").textContent,"125%");
      assert.equal(ui.find(".cctv-photo-info").hidden,false);
      assert.equal(ui.find("select").value,"0");
      assert.equal(ui.find(".cctv-photo-count").textContent,"사진 1 / 2");
      assert.equal(changed.length,1,"도로 정보만 도착했을 때 지도 이동을 다시 통지하지 않는다");
    }
    roadInfo={status:"ready",label:"닫기 전 도로"};
    ui.viewer.refreshRoadInfo();
    ui.find(".cctv-photo-close").click();
    const closedReads=reads;
    ui.viewer.refreshRoadInfo();
    assert.equal(reads,closedReads);
    assert.equal(road.hidden,true);
    assert.equal(road.textContent,"");
    assert.equal(road.hasAttribute("data-road-status"),false);
    ui.open();
    assert.equal(road.textContent,"사진 도로 · 닫기 전 도로");
    const reopenedReads=reads;
    ui.open(siteB);
    ui.viewer.refreshRoadInfo();
    assert.equal(road.hidden,true);
    assert.equal(road.textContent,"");
    assert.equal(reads,reopenedReads,"빈 지점을 열면 이전 사진의 도로를 조회하지 않는다");
    assert.equal(changed.length,2);
    ui.viewer.destroy();
    assert.doesNotThrow(()=>ui.viewer.refreshRoadInfo());
    assert.equal(reads,reopenedReads);
    assert.equal(ui.find(".cctv-photo-road"),null);
    assert.equal(changed.length,2);
  });
}

test("사진 목록은 GCTV 촬영 설명을 번호·한글 방향으로 줄이고 원문과 선택을 보존한다",t=>{
  const cases=[
    ["GCTV 3-2 주차 차량·장애물 배치 촬영 · east","GCTV 3-2 · 동쪽"],
    ["GCTV 3-3 주차 차량·장애물 배치 촬영 · south","GCTV 3-3 · 남쪽"],
    ["GCTV 3-1 주차 차량·장애물 배치 촬영 · NORTH","GCTV 3-1 · 북쪽"],
    ["GCTV 4-4 주차 차량·장애물 배치 촬영 · west","GCTV 4-4 · 서쪽"],
    ["EXP-20261026: GCTV3-2 배치 촬영 · north-east","GCTV 3-2 · 북동쪽"],
    ["GCTV 3-2 배치 촬영 · northwest","GCTV 3-2 · 북서쪽"],
    ["GCTV 3-2 배치 촬영 · south east","GCTV 3-2 · 남동쪽"],
    ["GCTV 3-2 배치 촬영 · SOUTH-WEST","GCTV 3-2 · 남서쪽"],
    ["GCTV 3-2 배치 촬영 · 동쪽","GCTV 3-2 · 동쪽"],
    ["GCTV 3-2 배치 촬영","GCTV 3-2"],
    ["백서로 북쪽 · 구도 조정","백서로 북쪽 · 구도 조정"],
    ["다른 구도 · east","다른 구도 · 동쪽"],
    ["north","북쪽"],
    ["Synthetic PNG: no 3D capture or analysis","Synthetic PNG: no 3D capture or analysis"],
  ];
  const records=[{...groups[0],label:"백서로224번길 접점 · 동쪽 골목",
    photos:cases.map(([label],i)=>({...groups[0].photos[0],label,url:`./photo-${i}.jpg`}))}];
  const original=structuredClone(records),ui=setup(t,{records});ui.open();
  const select=ui.find('select[aria-label="사진 선택"]');
  cases.forEach(([raw,short],i)=>{
    assert.equal(select.options[i].textContent,`사진 ${i+1} · ${records[0].label} · ${short}`);
    select.value=String(i);select.dispatchEvent(new ui.w.Event("change"));
    assert.equal(ui.viewer.getSelection().photo.url,records[0].photos[i].url);
    assert.ok(ui.find(".cctv-photo-info").textContent.includes(raw),"정보 패널은 전체 촬영 설명을 유지한다");
  });
  assert.deepEqual(records,original,"표시 이름 때문에 원본 메타데이터를 변경하지 않는다");
});

test("사진 위 화살표와 사진 선택은 사진·설명을 함께 바꾸고 늦은 이미지 사건을 무시한다",t => {
  const ui = setup(t);
  ui.open();
  const oldImage = ui.find(".cctv-photo-image");
  ui.imageEvent("load");
  assert.equal(oldImage.hidden,false);
  assert.equal(ui.find(".cctv-photo-message").hidden,true);
  assert.equal(ui.find('[data-photo-step="-1"]').disabled,true);
  ui.find('[data-photo-step="1"]').click();
  assert.equal(oldImage.isConnected,false);
  assert.equal(ui.find(".cctv-photo-count").textContent,"사진 2 / 2");
  assert.equal(ui.find(".cctv-photo-direction").textContent,"남쪽");
  assert.equal(ui.find(".cctv-photo-captured").textContent,"미제공");
  assert.equal(ui.find(".cctv-photo-capture-location").textContent,"좌표 미제공");
  assert.equal(ui.find(".cctv-photo-capture-basis").textContent,"현장 촬영");
  assert.equal(ui.find('[data-photo-step="1"]').disabled,false,"마지막 사진에서도 다음 화살표로 순환할 수 있다");
  oldImage.dispatchEvent(new ui.w.Event("error"));
  assert.equal(ui.find(".cctv-photo-message").textContent,"사진을 불러오는 중입니다.");
  ui.find('[data-photo-step="-1"]').click();
  assert.equal(ui.find(".cctv-photo-count").textContent,"사진 1 / 2");
  ui.find("select").value = "1";
  ui.find("select").dispatchEvent(new ui.w.Event("change"));
  assert.match(ui.find(".cctv-photo-image").src,/south.jpg$/);
});

test("사진 로드 실패·빈 지점을 구분하고 다른 지점에 이전 사진을 남기지 않는다",t => {
  const ui = setup(t);
  ui.open(); ui.imageEvent("error");
  assert.equal(ui.find(".cctv-photo-image").hidden,true);
  assert.equal(ui.find(".cctv-photo-image").hasAttribute("src"),false);
  assert.equal(ui.find(".cctv-photo-message").textContent,"사진을 불러오지 못했습니다.");
  ui.open(siteB);
  assert.equal(ui.find(".cctv-photo-image"),null);
  assert.match(ui.find(".cctv-photo-message").textContent,/연결된 현장 사진이 없습니다/);
  assert.equal(ui.find(".cctv-photo-count").textContent,"사진 0장");
  assert.equal(ui.find(".cctv-photo-navigation").hidden,true);
  assert.equal(ui.find(".cctv-photo-site-address").textContent,"주소 미제공");
  assert.equal(ui.find(".cctv-photo-site-location").textContent,"좌표 미제공");
});

test("사진을 먼저 표시하고 정보 보기는 옆 패널을 열며 현재 사진의 위치를 유지한다",t => {
  const ui = setup(t);
  ui.open();
  const info = ui.find(".cctv-photo-info"), toggle = ui.find(".cctv-photo-info-toggle");
  assert.equal(info.hidden,true);
  assert.equal(ui.find(".cctv-photo-close").getAttribute("aria-label"),"사진 닫기");
  assert.equal(toggle.previousElementSibling,ui.find(".cctv-photo-site"),"아이콘이 없는 사진창도 정보 버튼을 골목 설명 바로 오른쪽에 둔다");
  assert.equal(toggle.closest(".cctv-photo-header"),ui.find(".cctv-photo-header"));
  assert.equal(toggle.closest(".cctv-photo-stage"),null);
  const icon = toggle.querySelector("svg");
  assert.ok(icon,"정보 버튼에 SVG 아이콘이 있다");
  assert.equal(icon.getAttribute("aria-hidden"),"true");
  assert.equal(toggle.getAttribute("aria-label"),"정보 보기");
  assert.equal(toggle.title,"정보 보기");
  assert.equal(toggle.getAttribute("aria-expanded"),"false");
  assert.equal(toggle.getAttribute("aria-controls"),info.id);
  assert.equal(document.activeElement,toggle);
  const image = ui.find(".cctv-photo-image");
  toggle.click();
  assert.equal(info.hidden,false);
  assert.equal(ui.find("dialog").open,true);
  assert.equal(ui.find("dialog").classList.contains("has-info"),true);
  assert.equal(toggle.getAttribute("aria-expanded"),"true");
  assert.equal(toggle.getAttribute("aria-label"),"정보 닫기");
  assert.equal(toggle.title,"정보 닫기");
  assert.equal(toggle.querySelector("svg"),icon,"토글할 때 아이콘을 텍스트로 바꾸지 않는다");
  assert.equal(ui.find(".cctv-photo-image"),image,"정보를 열어도 사진을 재요청하지 않는다");
  ui.find('[data-photo-step="1"]').click();
  assert.equal(info.hidden,false,"사진 변경 중에도 정보 패널을 유지한다");
  assert.equal(info.querySelector(".cctv-photo-direction").textContent,"남쪽");
  assert.equal(info.querySelector(".cctv-photo-capture-location").textContent,"좌표 미제공");
  toggle.click();
  assert.equal(info.hidden,true);
  assert.equal(ui.find("dialog").classList.contains("has-info"),false);
  assert.equal(toggle.getAttribute("aria-label"),"정보 보기");
  assert.equal(toggle.title,"정보 보기");
  assert.equal(toggle.getAttribute("aria-expanded"),"false");
  assert.equal(toggle.querySelector("svg"),icon);
  assert.match(ui.find(".cctv-photo-image").src,/south.jpg$/);
  toggle.click();
  document.dispatchEvent(new ui.w.KeyboardEvent("keydown",{key:"Escape",bubbles:true,cancelable:true}));
  ui.open();
  assert.equal(info.hidden,true,"다시 열 때는 사진 우선 화면으로 돌아간다");
  assert.equal(toggle.getAttribute("aria-label"),"정보 보기");
  assert.equal(toggle.getAttribute("aria-expanded"),"false");
  assert.equal(toggle.querySelector("svg"),icon,"다시 열어도 같은 정보 아이콘을 유지한다");
  assert.equal(document.activeElement,toggle);
});

test("사진창 안의 오른쪽 방향키는 끝에서 처음으로 넘기고 첫 장의 왼쪽·닫힌 창은 유지한다",t => {
  const ui = setup(t);
  const key = (value,target=ui.find(".cctv-photo-info-toggle"),modifiers={}) => {
    const event = new ui.w.KeyboardEvent("keydown",{key:value,bubbles:true,cancelable:true,...modifiers});
    target.dispatchEvent(event);
    return event.defaultPrevented;
  };
  assert.equal(key("ArrowRight"),false,"사진창이 닫혀 있으면 지도 키를 가로채지 않는다");
  ui.open();
  const first = ui.find(".cctv-photo-image");
  assert.equal(key("ArrowLeft"),true);
  assert.equal(ui.find(".cctv-photo-image"),first,"첫 사진에서 불필요하게 다시 로드하지 않는다");
  assert.equal(key("ArrowRight",ui.find("select")),true);
  assert.equal(ui.find(".cctv-photo-count").textContent,"사진 2 / 2");
  const last = ui.find(".cctv-photo-image");
  key("ArrowRight");
  const wrapped = ui.find(".cctv-photo-image");
  assert.notEqual(wrapped,last);
  assert.match(wrapped.src,/north.jpg$/);
  assert.equal(ui.find(".cctv-photo-count").textContent,"사진 1 / 2");
  assert.equal(key("ArrowLeft",ui.find(".cctv-photo-info-toggle"),{altKey:true}),false,"브라우저 단축키를 유지한다");
  assert.equal(ui.find(".cctv-photo-image"),wrapped);
  key("ArrowLeft",ui.find(".cctv-photo-info-toggle"));
  assert.equal(ui.find(".cctv-photo-image"),wrapped,"첫 사진에서 왼쪽 방향키는 마지막 사진으로 순환하지 않는다");
  assert.equal(ui.find(".cctv-photo-count").textContent,"사진 1 / 2");
  key("Escape");
  assert.equal(key("ArrowRight"),false);
});

test("확대된 상태에서 방향키로 사진을 바꾸면 새 사진은 화면 맞춤으로 시작한다",t => {
  const ui = setup(t);
  ui.open();
  const image = ui.find(".cctv-photo-image");
  Object.defineProperties(image,{naturalWidth:{value:1200},naturalHeight:{value:1600}});
  ui.find(".cctv-photo-stage").getBoundingClientRect = () => ({left:0,top:0,width:800,height:600});
  ui.imageEvent("load");
  ui.find('[data-photo-zoom="in"]').click();
  assert.equal(ui.find(".cctv-photo-zoom-value").textContent,"125%");
  ui.find(".cctv-photo-info-toggle").dispatchEvent(new ui.w.KeyboardEvent("keydown",{key:"ArrowRight",bubbles:true,cancelable:true}));
  assert.equal(ui.find(".cctv-photo-count").textContent,"사진 2 / 2");
  assert.equal(ui.find(".cctv-photo-zoom-value").textContent,"100%");
  assert.equal(ui.find(".cctv-photo-stage").classList.contains("is-zoomed"),false);
});

for(const native of [false,true]){
  test(`${native ? "native" : "fallback"} 팝업은 닫기 버튼·Esc·cancel 후 포커스를 돌리고 재열기·정리를 지원한다`,t => {
    const ui = setup(t,{native});
    const mapFocus = ui.find("#map-focus");
    for(const method of ["button","escape","cancel"]){
      mapFocus.focus(); ui.open();
      assert.equal(document.activeElement,ui.find(".cctv-photo-info-toggle"));
      if(method === "button") ui.find(".cctv-photo-close").click();
      else if(method === "escape") document.dispatchEvent(new ui.w.KeyboardEvent("keydown",{key:"Escape",bubbles:true,cancelable:true}));
      else ui.find("dialog").dispatchEvent(new ui.w.Event("cancel",{cancelable:true}));
      assert.equal(ui.find("dialog").open,false);
      assert.equal(document.activeElement,mapFocus);
      assert.equal(ui.find(".cctv-photo-backdrop"),null);
    }
    ui.open();
    ui.viewer.destroy();
    assert.equal(ui.find("dialog"),null);
    assert.equal(ui.find(".cctv-photo-backdrop"),null);
    assert.equal(ui.open(),false);
  });
}

test("GitHub Pages 하위 경로에서 공개용 사본을 바로 표시하고 파일 선택을 요구하지 않는다",t => {
  const ui = setup(t,{url:"https://example.github.io/fire-lane/dev/demo.html"});
  assert.equal(ui.open(),true);
  assert.equal(ui.find(".cctv-photo-image").src,"https://example.github.io/fire-lane/dev/assets/demo/cctv/north.jpg");
  ui.imageEvent("load");
  assert.equal(ui.find(".cctv-photo-image").hidden,false);
  assert.doesNotMatch(ui.find("dialog").textContent,/로컬|폴더|파일 선택/);
  assert.equal(ui.find("input"),null);
});

test("localhost에서도 외부·data URL은 사진 주소로 사용하지 않는다",t => {
  for(const url of ["https://example.com/photo.jpg","data:image/png;base64,AA==","//127.0.0.1:9000/other.jpg"]){
    const ui = setup(t,{records:[{...groups[0],photos:[{...groups[0].photos[0],url}]}]});
    ui.open();
    assert.equal(ui.find(".cctv-photo-image"),null);
    assert.equal(ui.find(".cctv-photo-message").textContent,"사진을 불러오지 못했습니다.");
    ui.viewer.destroy();
  }
});

test("IPv4·IPv6 루프백에서도 같은 origin 사진을 즉시 연다",t => {
  for(const url of ["http://127.0.0.1:8000/demo.html","http://[::1]:8000/demo.html"]){
    const ui = setup(t,{url});
    ui.open();
    assert.ok(ui.find(".cctv-photo-image"));
    assert.equal(new URL(ui.find(".cctv-photo-image").src).origin,new URL(url).origin);
    ui.viewer.destroy();
  }
});


// 사진 요소 전체가 아닌 실제 object-fit 사진과 검은 여백을 구분해 클릭한다.
function blankClickFixture(ui){
  const stage = ui.find(".cctv-photo-stage"), dialog = ui.find("dialog");
  stage.getBoundingClientRect = () => ({left:100,top:100,right:900,bottom:700,width:800,height:600});
  dialog.getBoundingClientRect = () => ({left:80,top:50,right:920,bottom:750,width:840,height:700});
  Object.defineProperties(ui.find(".cctv-photo-image"),{naturalWidth:{value:400},naturalHeight:{value:600}});
  ui.imageEvent("load");
  function pointer(type,x,y,target=stage){
    const event = new ui.w.Event(type,{bubbles:true,cancelable:true});
    Object.defineProperties(event,{pointerId:{value:1},button:{value:0},isPrimary:{value:true},
      clientX:{value:x},clientY:{value:y}});
    target.dispatchEvent(event);
  }
  function click(x,y,target=stage){
    target.dispatchEvent(new ui.w.MouseEvent("click",{bubbles:true,cancelable:true,button:0,clientX:x,clientY:y}));
  }
  function tap(x,y,target=stage){
    pointer("pointerdown",x,y,target); pointer("pointerup",x,y,target); click(x,y,target);
  }
  return {stage,dialog,pointer,click,tap};
}

for(const native of [false,true]){
  test((native ? "native" : "fallback")+" 여백 화살표는 창과 정보를 유지하며 방향키와 한 장씩 이동한다",t=>{
    const records=[{...groups[0],photos:[...groups[0].photos,
      {filename:"west.jpg",label:"서쪽",url:"./assets/demo/cctv/west.jpg"}]}];
    const ui=setup(t,{native,records});ui.open();
    const box=blankClickFixture(ui);
    const previous=ui.find('[data-photo-step="-1"]'),next=ui.find('[data-photo-step="1"]');
    assert.ok(previous&&next,"사진 영역에 좌우 화살표가 있다");
    for(const [button,name,side] of [[previous,"이전 사진","previous"],[next,"다음 사진","next"]]){
      assert.equal(button.type,"button");
      assert.equal(button.getAttribute("aria-label"),name);
      assert.ok(button.classList.contains("cctv-photo-arrow"));
      assert.ok(button.classList.contains(`cctv-photo-arrow-${side}`));
      assert.equal(button.closest(".cctv-photo-stage"),box.stage);
      assert.equal(button.hidden,false);
    }
    const first=ui.find(".cctv-photo-image");
    assert.equal(previous.disabled,true);assert.equal(next.disabled,false);
    previous.click();
    assert.equal(ui.find(".cctv-photo-image"),first,"첫 장의 이전 화살표는 순환·재요청하지 않는다");
    ui.find(".cctv-photo-info-toggle").click();
    ui.find('[data-photo-zoom="in"]').click();
    assert.equal(ui.find(".cctv-photo-zoom-value").textContent,"125%");
    // SVG까지 클릭해도 버튼의 검은 여백을 팝업 닫기 클릭으로 해석하지 않는다.
    box.tap(850,400,next.querySelector("svg")||next);
    assert.equal(box.dialog.open,true);
    assert.equal(ui.find(".cctv-photo-count").textContent,"사진 2 / 3","한 번 클릭으로 한 장만 이동한다");
    assert.match(ui.find(".cctv-photo-image").src,/south.jpg$/);
    assert.equal(ui.find(".cctv-photo-zoom-value").textContent,"100%");
    assert.equal(box.stage.classList.contains("is-zoomed"),false);
    assert.equal(ui.find(".cctv-photo-info").hidden,false);
    assert.equal(ui.find(".cctv-photo-direction").textContent,"남쪽");
    assert.equal(previous.disabled,false);assert.equal(next.disabled,false);
    next.dispatchEvent(new ui.w.KeyboardEvent("keydown",{key:"ArrowRight",bubbles:true,cancelable:true}));
    assert.equal(ui.find(".cctv-photo-count").textContent,"사진 3 / 3");
    assert.equal(next.disabled,false);
    const last=ui.find(".cctv-photo-image");
    next.click();
    assert.notEqual(ui.find(".cctv-photo-image"),last);
    assert.equal(ui.find(".cctv-photo-count").textContent,"사진 1 / 3","마지막 장에서 다음 화살표는 첫 장으로 순환한다");
    next.dispatchEvent(new ui.w.KeyboardEvent("keydown",{key:"ArrowRight",bubbles:true,cancelable:true}));
    assert.equal(ui.find(".cctv-photo-count").textContent,"사진 2 / 3");
    assert.equal(next.disabled,false,"방향키도 여백 화살표 상태를 갱신한다");
    box.tap(150,400,previous.querySelector("svg")||previous);
    assert.equal(ui.find(".cctv-photo-count").textContent,"사진 1 / 3");
    assert.equal(previous.disabled,true);
    assert.equal(box.dialog.open,true);
    assert.equal(ui.find(".cctv-photo-info").hidden,false);
    assert.equal(ui.find(".cctv-photo-direction").textContent,"북쪽");
  });
}

test("전체 사진이 한 장이거나 빈 지점을 열면 화살표를 숨기고 넘김으로 재통지하지 않는다",t=>{
  const changed=[];
  const records=[{...groups[0],photos:[groups[0].photos[0]]},groups[1]];
  const ui=setup(t,{records,onPhotoChange:(group,photo)=>changed.push({group,photo})});
  for(const siteId of [siteA,siteB]){
    ui.open(siteId);
    const arrows=[...ui.find("dialog").querySelectorAll("[data-photo-step]")];
    assert.ok(arrows.every(button=>button.hidden));
    assert.equal(ui.find("dialog").open,true);
    const image=ui.find(".cctv-photo-image"), count=changed.length;
    arrows.forEach(button=>button.click());
    for(const key of ["ArrowRight","ArrowLeft"])
      ui.find("select").dispatchEvent(new ui.w.KeyboardEvent("keydown",{key,bubbles:true,cancelable:true}));
    ui.find("select").value="0";
    ui.find("select").dispatchEvent(new ui.w.Event("change"));
    assert.equal(ui.find(".cctv-photo-image"),image,"사진 한 장이나 빈 지점에서 불필요하게 다시 로드하지 않는다");
    assert.equal(changed.length,count,"넘길 사진이 없으면 지도 이동을 재통지하지 않는다");
  }
  assert.deepEqual(changed,[{group:records[0],photo:records[0].photos[0]}]);
});

test("사진이 한 장인 CCTV에서도 화살표·방향키는 사진이 있는 이웃 CCTV로 넘어간다",t=>{
  // 2026-11-18 사용자 요청(DECISIONS §447). 사진 선택 목록·장수는 현재 CCTV 기준 그대로다(#409).
  const records=[groups[0],{...groups[1],photos:[{label:"서쪽",url:"./assets/demo/cctv/west.jpg"}]}];
  const changed=[];
  const ui=setup(t,{records,onPhotoChange:group=>changed.push(group)});ui.open(siteB);
  assert.equal(ui.find(".cctv-photo-count").textContent,"사진 1 / 1","장수는 지도에서 연 CCTV의 사진만 센다(#409)");
  const [previous,next]=ui.find("dialog").querySelectorAll("[data-photo-step]");
  const key=value=>ui.find("select").dispatchEvent(new ui.w.KeyboardEvent("keydown",{key:value,bubbles:true,cancelable:true}));
  assert.ok(!previous.hidden && !next.hidden,"다른 CCTV에 사진이 있으면 화살표를 보인다");
  previous.click();
  assert.equal(ui.find(".cctv-photo-site").textContent,records[0].label,"이전 CCTV의 마지막 사진으로 넘어가며 이름을 바꾼다");
  assert.match(ui.find(".cctv-photo-image").src,/south.jpg$/);
  assert.equal(ui.find(".cctv-photo-count").textContent,"사진 2 / 2");
  assert.equal(ui.find("select").options.length,2,"사진 목록도 넘어간 CCTV 기준으로 바꾼다");
  next.click();
  assert.equal(ui.find(".cctv-photo-site").textContent,records[1].label);
  assert.match(ui.find(".cctv-photo-image").src,/west.jpg$/);
  assert.equal(ui.find("select").options.length,1);
  key("ArrowRight");
  assert.equal(ui.find(".cctv-photo-site").textContent,records[0].label,"전체 마지막 사진의 다음은 첫 CCTV의 첫 사진이다");
  assert.match(ui.find(".cctv-photo-image").src,/north.jpg$/);
  assert.equal(previous.disabled,true,"전체 첫 사진에서 왼쪽 화살표는 비활성이다");
  const first=ui.find(".cctv-photo-image");
  key("ArrowLeft");
  assert.equal(ui.find(".cctv-photo-image"),first,"전체 첫 사진의 이전은 마지막으로 순환하지 않는다");
  assert.deepEqual(changed,[records[1],records[0],records[1],records[0]],"넘길 때마다 현재 CCTV를 한 번씩 통지한다");
});

test("도착지 주변에 옮겨 갈 CCTV가 없으면 방향키는 사진 넘기기로 처리한다",t=>{
  const ui=setup(t);ui.open();
  const steps=[];
  ui.viewer.setCameraNavigation(delta=>{steps.push(delta);return false;});
  ui.find("select").dispatchEvent(new ui.w.KeyboardEvent("keydown",{key:"ArrowRight",bubbles:true,cancelable:true}));
  assert.deepEqual(steps,[1]);
  assert.equal(ui.find(".cctv-photo-count").textContent,"사진 2 / 2","CCTV 이동이 false 를 돌려주면 다음 사진으로 넘긴다");
  ui.viewer.setCameraNavigation(delta=>{steps.push(delta);return true;});
  ui.find("select").dispatchEvent(new ui.w.KeyboardEvent("keydown",{key:"ArrowLeft",bubbles:true,cancelable:true}));
  assert.equal(ui.find(".cctv-photo-count").textContent,"사진 2 / 2","CCTV 이동이 처리한 키로 사진을 또 넘기지 않는다");
});

test("사진 선택 목록의 범위 밖 인덱스는 처음으로 순환하지 않는다",t=>{
  const changed=[];
  const ui=setup(t,{onPhotoChange:(group,photo)=>changed.push({group,photo})});
  ui.open();
  const select=ui.find("select");
  select.value="1";
  select.dispatchEvent(new ui.w.Event("change"));
  const last=ui.find(".cctv-photo-image");
  for(const value of ["2","-1","0.5","invalid"]){
    const option=document.createElement("option");
    option.value=value;
    select.append(option);
    select.value=value;
    select.dispatchEvent(new ui.w.Event("change"));
    assert.equal(ui.find(".cctv-photo-image"),last,"잘못된 선택값을 다음 화살표의 순환으로 처리하지 않는다");
    assert.equal(ui.find(".cctv-photo-count").textContent,"사진 2 / 2");
    assert.equal(changed.length,2,"범위 밖·소수·숫자가 아닌 선택은 통지하지 않는다");
    option.remove();
  }
  select.value="0";
  select.dispatchEvent(new ui.w.Event("change"));
  assert.equal(ui.find(".cctv-photo-count").textContent,"사진 1 / 2");
  assert.equal(changed.length,3);
  assert.equal(changed.at(-1).photo,groups[0].photos[0],"정확한 인덱스 선택은 그대로 지원한다");
});

for(const native of [false,true]){
  test(`${native ? "native" : "fallback"} 전체 마지막 사진의 다음 화살표·방향키는 첫 사진으로 돌아가며 한 번만 통지한다`,t=>{
    const changed=[],closed=[];
    // 두 번째 CCTV는 사진이 없어 넘김 차례에 들지 않는 대조 지점이다. 사진이 있는 이웃으로 넘어가는 경우는 위 검사가 본다.
    const records=[groups[0],{...groups[1],label:"합성 교차로",address:"검수용 합성 도로 2",
      coordinates:[126.93,35.16],photos:[]}];
    const ui=setup(t,{native,records,onPhotoChange:(group,photo)=>changed.push({group,photo}),
      onClose:group=>closed.push(group)});
    for(const method of ["click","keyboard"]){
      ui.open(siteA);
      const next=ui.find('[data-photo-step="1"]'),previous=ui.find('[data-photo-step="-1"]');
      assert.equal(ui.find(".cctv-photo-count").textContent,"사진 1 / 2","지도 마커로 연 사진창은 그 CCTV의 사진만 센다");
      next.click();
      // 마지막 사진(남쪽)이 표시된 뒤에 창 배치와 이미지 크기를 적용한다.
      const box=blankClickFixture(ui),last=ui.find(".cctv-photo-image");
      assert.equal(ui.find(".cctv-photo-count").textContent,"사진 2 / 2");
      assert.equal(next.disabled,false,"다음 화살표는 마지막 사진에서도 활성 상태다");
      ui.find(".cctv-photo-info-toggle").click();
      ui.find('[data-photo-zoom="in"]').click();
      assert.equal(ui.find(".cctv-photo-zoom-value").textContent,"125%");
      const changedBefore=changed.length,closedBefore=closed.length;
      if(method==="click") box.tap(850,400,next.querySelector("svg"));
      else next.dispatchEvent(new ui.w.KeyboardEvent("keydown",{key:"ArrowRight",bubbles:true,cancelable:true}));
      const first=ui.find(".cctv-photo-image");
      assert.equal(box.dialog.open,true);
      assert.equal(last.isConnected,false);
      assert.match(first.src,/north.jpg$/);
      assert.equal(first.alt,"합성 골목 입구 · 북쪽 현장 촬영 사진");
      assert.equal(ui.find(".cctv-photo-site").textContent,records[0].label,"사진 없는 CCTV(합성 교차로)로 넘어가지 않는다");
      assert.equal(ui.find(".cctv-photo-site-address").textContent,records[0].address);
      assert.equal(ui.find(".cctv-photo-site-location").textContent,"35.150240, 126.920150");
      assert.equal(ui.find(".cctv-photo-direction").textContent,"북쪽");
      assert.equal(ui.find(".cctv-photo-captured").textContent,"2026-09-28 10:00");
      assert.equal(ui.find(".cctv-photo-capture-location").textContent,"35.150290, 126.920180");
      assert.equal(ui.find(".cctv-photo-capture-basis").textContent,"현장 촬영 · GPS 추정 · 오차 약 3.3 m");
      assert.equal(ui.find(".cctv-photo-info").hidden,false,"정보 패널을 연 상태를 유지한다");
      assert.equal(ui.find("select").value,"0");
      assert.equal(ui.find("select").selectedIndex,0);
      assert.equal(ui.find(".cctv-photo-count").textContent,"사진 1 / 2");
      assert.equal(ui.find(".cctv-photo-zoom-value").textContent,"100%");
      assert.equal(box.stage.classList.contains("is-zoomed"),false);
      assert.equal(changed.length,changedBefore+1,"한 번의 순환은 사진 변경을 정확히 한 번 통지한다");
      assert.equal(changed.at(-1).group,records[0]);
      assert.equal(changed.at(-1).photo,records[0].photos[0]);
      assert.equal(closed.length,closedBefore,"같은 CCTV 안의 순환은 강조를 정리하지 않는다");
      assert.equal(previous.disabled,true);
      assert.equal(next.disabled,false);
      previous.click();
      previous.dispatchEvent(new ui.w.KeyboardEvent("keydown",{key:"ArrowLeft",bubbles:true,cancelable:true}));
      assert.equal(ui.find(".cctv-photo-image"),first,"첫 사진의 이전 조작은 마지막으로 순환하지 않는다");
      last.dispatchEvent(new ui.w.Event("load"));
      last.dispatchEvent(new ui.w.Event("error"));
      assert.equal(ui.find(".cctv-photo-message").textContent,"사진을 불러오는 중입니다.");
      ui.imageEvent("load");
      assert.equal(first.hidden,false);
      assert.equal(changed.length,changedBefore+1,"이전 조작·이미지 사건으로 변경 통지를 반복하지 않는다");
    }
    assert.deepEqual(closed,[],"사진 없는 CCTV는 넘김으로 닿지 않는다");
  });
}

for(const native of [false,true]){
  test((native ? "native" : "fallback")+" 사진 안·확대 버튼은 유지하고 검은 여백 클릭만 닫는다",t=>{
    const ui=setup(t,{native}), focus=ui.find("#map-focus");
    focus.focus(); ui.open();
    const box=blankClickFixture(ui);
    const toggle=ui.find(".cctv-photo-info-toggle"), icon=toggle.querySelector("svg");
    box.tap(125,125,icon);
    assert.equal(box.dialog.open,true,"헤더 정보 아이콘 클릭은 여백 닫기로 처리하지 않는다");
    assert.equal(ui.find(".cctv-photo-info").hidden,false);
    assert.equal(toggle.querySelector("svg"),icon);
    box.tap(125,125,icon);
    assert.equal(box.dialog.open,true);
    assert.equal(ui.find(".cctv-photo-info").hidden,true);
    box.tap(500,400);
    assert.equal(box.dialog.open,true,"실제 사진 클릭은 닫지 않는다");
    box.tap(500,650,ui.find('[data-photo-zoom="in"]'));
    assert.equal(ui.find(".cctv-photo-zoom-value").textContent,"125%");
    box.tap(275,400);
    assert.equal(box.dialog.open,true,"확대해 사진이 된 영역은 닫지 않는다");
    box.tap(150,400);
    assert.equal(box.dialog.open,false,"확대 후에도 남은 검은 여백은 닫힌다");
    assert.equal(document.activeElement,focus);
  });
  test((native ? "native" : "fallback")+" 사진창 밖 지도 클릭·휠·방향키는 지도를 조작하고 사진을 유지한다",t=>{
    const ui=setup(t,{native}); ui.open();
    const box=blankClickFixture(ui);
    box.tap(90,90,box.dialog);
    assert.equal(box.dialog.open,true);
    const mapFocus=ui.find("#map-focus"), image=ui.find(".cctv-photo-image");
    let clicks=0;
    mapFocus.addEventListener("click",()=>clicks++);
    mapFocus.focus();
    box.tap(20,20,mapFocus);
    assert.equal(clicks,1);
    assert.equal(box.dialog.open,true,"지도 클릭 뒤에도 지도와 사진을 함께 본다");
    for(const event of [new ui.w.WheelEvent("wheel",{deltaY:100,bubbles:true,cancelable:true}),
      new ui.w.KeyboardEvent("keydown",{key:"ArrowRight",bubbles:true,cancelable:true})]){
      mapFocus.dispatchEvent(event);
      assert.equal(event.defaultPrevented,false,"지도 조작을 가로채지 않는다");
    }
    assert.equal(ui.find(".cctv-photo-image"),image,"지도 방향키가 사진을 넘기지 않는다");
    assert.equal(ui.find(".cctv-photo-zoom-value").textContent,"100%");
    assert.equal(document.activeElement,mapFocus);
  });
}

test("사진·검은 여백에서 시작한 드래그와 취소된 포인터는 사진창을 닫지 않는다",t=>{
  const ui=setup(t); ui.open();
  const box=blankClickFixture(ui);
  ui.find('[data-photo-zoom="in"]').click();
  for(const startX of [500,150]){
    box.pointer("pointerdown",startX,400);
    box.pointer("pointermove",200,500);
    box.pointer("pointermove",startX,400);
    box.pointer("pointerup",startX,400);
    box.click(startX,400);
    assert.equal(box.dialog.open,true,"왕복 드래그도 클릭으로 처리하지 않는다");
  }
  box.pointer("pointerdown",150,400);
  box.pointer("pointercancel",150,400);
  box.click(150,400);
  assert.equal(box.dialog.open,true);
  box.tap(150,400);
  assert.equal(box.dialog.open,false,"드래그·취소 뒤 새 여백 클릭은 정상 동작한다");
});

test("정보 아이콘으로 시작하되 Tab을 가두지 않고 지도에 옮긴 포커스를 유지한다",t=>{
  const ui=setup(t),mapFocus=ui.find("#map-focus");
  mapFocus.focus();ui.open();
  blankClickFixture(ui);
  const toggle=ui.find(".cctv-photo-info-toggle");
  const controls=[...ui.find("dialog").querySelectorAll("button:not([disabled]),select:not([disabled])")]
    .filter(control=>!control.closest("[hidden]"));
  assert.equal(controls[0],toggle,"탭 순서는 제목 옆 정보 버튼에서 시작한다(← 는 숨김, ✕ 는 오른쪽 끝)");
  assert.equal(controls[1],ui.find(".cctv-photo-close"),"오른쪽 끝의 닫기가 다음 조작이다");
  assert.equal(document.activeElement,toggle);
  const last=controls.at(-1);
  last.focus();
  const tab=new ui.w.KeyboardEvent("keydown",{key:"Tab",bubbles:true,cancelable:true});
  last.dispatchEvent(tab);
  assert.equal(tab.defaultPrevented,false,"Tab으로 사진창 밖으로 이동할 수 있다");
  assert.equal(document.activeElement,last,"jsdom은 브라우저의 기본 Tab 이동을 흉내내지 않는다");
  const back=new ui.w.KeyboardEvent("keydown",{key:"Tab",shiftKey:true,bubbles:true,cancelable:true});
  toggle.dispatchEvent(back);
  assert.equal(back.defaultPrevented,false);
  const other=ui.find("#map-other");
  other.focus();
  other.dispatchEvent(new ui.w.KeyboardEvent("keydown",{key:"Escape",bubbles:true,cancelable:true}));
  assert.equal(ui.find("dialog").open,false);
  assert.equal(document.activeElement,other,"이미 지도 도구를 쓰는 중이면 처음 지점으로 되돌리지 않는다");
});

for(const native of [false,true]){
  test(`${native ? "native" : "fallback"} 사진을 열고 바꿀 때만 현재 CCTV를 한 번 통지하고 닫힌 창은 통지하지 않는다`,t=>{
    const changed=[],changedPhotos=[],closed=[];
    const records=[groups[0],{...groups[1],coordinates:[126.93,35.15],
      photos:[{label:"동쪽",url:"./assets/demo/cctv/east.jpg"}]}];
    const ui=setup(t,{native,records,onPhotoChange:(group,photo)=>{
      changed.push(group);changedPhotos.push(photo);
    },onClose:group=>closed.push(group)});
    assert.deepEqual(changed,[],"사진창 초기화만으로 이동하지 않는다");
    ui.open();
    assert.deepEqual(changed,[records[0]],"최초 열기에서 한 번 통지한다");
    assert.equal(changedPhotos[0],records[0].photos[0],"열린 사진의 실제 객체를 두 번째 인자로 전달한다");
    const box=blankClickFixture(ui);
    ui.find('[data-photo-zoom="in"]').click();
    const image=ui.find(".cctv-photo-image");
    ui.find(".cctv-photo-info-toggle").click();
    ui.find(".cctv-photo-info-toggle").click();
    assert.deepEqual(changed,[records[0]],"이미지 로드·확대·정보 토글은 이동을 반복하지 않는다");
    assert.equal(box.dialog.open,true);
    assert.equal(ui.find(".cctv-photo-image"),image);
    assert.equal(ui.find(".cctv-photo-zoom-value").textContent,"125%");
    ui.find('[data-photo-step="1"]').click();
    assert.deepEqual(changed,[records[0],records[0]],"같은 CCTV의 다른 사진도 한 번 통지한다");
    assert.equal(changedPhotos[1],records[0].photos[1],"같은 CCTV라도 사진을 넘기면 새 사진 객체를 전달한다");
    assert.notEqual(changedPhotos[0],changedPhotos[1]);
    assert.deepEqual(closed,[],"같은 CCTV 사진 넘김으로 이전 강조를 정리하지 않는다");
    image.dispatchEvent(new ui.w.Event("load"));
    image.dispatchEvent(new ui.w.Event("error"));
    ui.imageEvent("error");
    ui.imageEvent("load");
    ui.find("select").dispatchEvent(new ui.w.Event("change"));
    assert.equal(changed.length,2,"늦은 load/error·현재 이미지 사건·같은 사진 선택으로 재통지하지 않는다");
    ui.open();
    assert.deepEqual(changed,[records[0],records[0],records[0]],"열려 있는 CCTV를 다시 열어도 한 번 통지한다");
    assert.equal(changedPhotos[2],records[0].photos[0],"마커에서 다시 열면 첫 사진의 방향 근거를 전달한다");
    assert.deepEqual(closed,[],"같은 CCTV를 다시 열 때는 강조를 유지한다");
    ui.open(siteB);
    assert.deepEqual(closed,[records[0]],"다른 CCTV를 열기 전에 이전 강조를 정리한다");
    assert.deepEqual(changed,[records[0],records[0],records[0],records[1]]);
    assert.equal(changedPhotos[3],records[1].photos[0]);
    ui.find(".cctv-photo-close").click();
    assert.deepEqual(closed,[records[0],records[1]],"close 사건과 닫기 함수가 중복 정리하지 않는다");
    ui.find('[data-photo-step="-1"]').click();
    ui.find('[data-photo-step="1"]').click();
    ui.find("select").value="0";
    ui.find("select").dispatchEvent(new ui.w.Event("change"));
    ui.find("select").dispatchEvent(new ui.w.KeyboardEvent("keydown",{key:"ArrowLeft",bubbles:true,cancelable:true}));
    ui.find("select").dispatchEvent(new ui.w.KeyboardEvent("keydown",{key:"ArrowRight",bubbles:true,cancelable:true}));
    assert.equal(changed.length,4,"닫힌 사진창의 선택·화살표·방향키는 통지하지 않는다");
    ui.open();
    assert.deepEqual(changed,[records[0],records[0],records[0],records[1],records[0]],"닫은 뒤 다시 열 때도 한 번 통지한다");
    ui.find("dialog").dispatchEvent(new ui.w.Event("close"));
    assert.equal(closed.length,2,"다시 연 뒤 이전 창의 늦은 close 사건은 무시한다");
    assert.equal(changed.length,5);
    ui.viewer.destroy();
    assert.equal(closed.length,3,"뷰어 정리 때 열린 지점의 강조도 정리한다");
    assert.equal(closed.at(-1),records[0]);
    assert.equal(changed.length,5,"정리는 사진 변경으로 통지하지 않는다");
  });
}

test("설치 좌표가 잘못된 사진도 원래 CCTV 그룹을 통지하고 빈 지점은 통지하지 않는다",t=>{
  const changed=[];
  const records=[undefined,[126],[181,35],[126,91],["126",35],[NaN,35]].map((coordinates,index)=>({
    ...groups[0],siteId:`missing-${index}`,coordinates,
  }));
  const ui=setup(t,{records:[...records,groups[1]],onPhotoChange:group=>changed.push(group)});
  for(const group of records){
    ui.open(group.siteId);
    assert.equal(changed.at(-1),group,"지도 지원 모듈이 설치 좌표를 검증하도록 원래 그룹을 전달한다");
    assert.equal(ui.find("dialog").open,true);
    assert.equal(ui.find(".cctv-photo-capture-location").textContent,"35.150290, 126.920180");
  }
  assert.deepEqual(changed,records);
  ui.open(siteB);
  ui.find("select").value="0";
  ui.find("select").dispatchEvent(new ui.w.Event("change"));
  ui.find('[data-photo-step="1"]').click();
  ui.find("select").dispatchEvent(new ui.w.KeyboardEvent("keydown",{key:"ArrowRight",bubbles:true,cancelable:true}));
  assert.equal(ui.find(".cctv-photo-image"),null);
  assert.deepEqual(changed,records,"빈 지점·빈 지점에서의 넘김 시도는 다른 사진의 CCTV로 이동하지 않는다");
  assert.equal(ui.open("unregistered"),false);
  assert.deepEqual(changed,records,"등록되지 않은 지점도 변경 사건을 만들지 않는다");
});

for(const native of [false,true]){
  test(`${native ? "native" : "fallback"} 화살표·방향키는 끝에서 이웃 CCTV로 이어지고 사진 선택은 현재 CCTV 안에서 고르며 CCTV 정보와 변경 통지를 함께 갱신한다`,t=>{
    const changed=[],closed=[],events=[];
    const records=[groups[0],{
      siteId:siteB,label:"합성 교차로",address:"검수용 합성 도로 2",coordinates:[126.93,35.16],photos:[
        {label:"동쪽",url:"./assets/demo/cctv/east.jpg",captureCoordinates:[126.9301,35.1602]},
        {label:"서쪽",url:"./assets/demo/cctv/west.jpg"},
      ]
    },{siteId:"missing",label:"설치 좌표 미제공",photos:[{label:"북쪽",url:"./assets/demo/cctv/unknown.jpg"}]}];
    const ui=setup(t,{native,records,onPhotoChange:(group,photo)=>{
      assert.equal(document.querySelector(".cctv-photo-site").textContent,group.label,"통지 전에 현재 CCTV 제목을 갱신한다");
      assert.ok(group.photos.includes(photo),"현재 CCTV에 연결된 사진 객체를 전달한다");
      assert.equal(document.querySelector(".cctv-photo-image").src,new URL(photo.url,document.location.href).href,
        "사진 선택 방식과 관계없이 표시된 사진과 통지된 사진이 일치한다");
      changed.push(group);events.push(["change",group.siteId]);
    },onClose:group=>{closed.push(group);events.push(["close",group.siteId]);}});
    ui.open();
    const select=ui.find("select");
    assert.equal(select.getAttribute("aria-label"),"사진 선택");
    assert.equal(select.options.length,2,"지도에서 연 CCTV의 사진만 목록에 둔다(#409)");
    assert.ok([...select.options].every(option=>option.textContent.includes(records[0].label)));
    assert.deepEqual(changed,[records[0]]);
    ui.find(".cctv-photo-info-toggle").click();
    ui.find('[data-photo-step="1"]').click();
    assert.deepEqual(closed,[],"같은 CCTV의 다른 방향 사진은 기존 강조를 유지한다");
    assert.deepEqual(changed,[records[0],records[0]]);
    assert.equal(ui.find(".cctv-photo-count").textContent,"사진 2 / 2");
    ui.find('[data-photo-step="1"]').click();
    // 마지막 사진의 다음은 사진이 있는 이웃 CCTV의 첫 사진이다(2026-11-18 사용자 요청, DECISIONS §447).
    assert.deepEqual(closed,[records[0]],"이웃 CCTV로 넘어가면 이전 강조를 정리한다");
    assert.deepEqual(changed,[records[0],records[0],records[1]],"넘어간 CCTV를 한 번 통지한다");
    assert.deepEqual(events.slice(-2),[["close",records[0].siteId],["change",records[1].siteId]]);
    assert.equal(ui.find(".cctv-photo-site").textContent,records[1].label);
    assert.equal(ui.find(".cctv-photo-count").textContent,"사진 1 / 2");
    assert.match(ui.find(".cctv-photo-image").src,/east.jpg$/);
    assert.ok([...select.options].every(option=>option.textContent.includes(records[1].label)),"사진 목록은 넘어간 CCTV 기준이다");
    select.dispatchEvent(new ui.w.KeyboardEvent("keydown",{key:"ArrowLeft",bubbles:true,cancelable:true}));
    assert.equal(changed.length,4,"방향키로 이전 CCTV의 마지막 사진에 돌아가며 한 번 통지한다");
    assert.equal(ui.find(".cctv-photo-site").textContent,records[0].label);
    assert.match(ui.find(".cctv-photo-image").src,/south.jpg$/);
    const oldImage=ui.find(".cctv-photo-image");
    // 지도에서 다른 CCTV를 다시 선택하는 경로도 그대로다.
    ui.open(siteB);
    assert.deepEqual(closed,[records[0],records[1],records[0]],"다른 CCTV로 바뀔 때마다 이전 강조를 정리한다");
    assert.equal(changed.length,5);
    assert.equal(changed.at(-1),records[1],"다른 CCTV를 선택하면 새 그룹을 한 번 전달한다");
    assert.deepEqual(events.slice(-2),[["close",records[0].siteId],["change",records[1].siteId]],"이전 강조를 정리한 뒤 새 사진을 통지한다");
    assert.equal(ui.find(".cctv-photo-site").textContent,records[1].label);
    assert.equal(ui.find(".cctv-photo-site-address").textContent,records[1].address);
    assert.equal(ui.find(".cctv-photo-site-location").textContent,"35.160000, 126.930000");
    assert.equal(ui.find(".cctv-photo-capture-location").textContent,"35.160200, 126.930100");
    assert.equal(ui.find(".cctv-photo-count").textContent,"사진 1 / 2","CCTV 마커는 해당 CCTV의 첫 사진을 연다");
    assert.equal(select.options.length,2);
    assert.ok([...select.options].every(option=>option.textContent.includes(records[1].label)),"사진 목록도 새 CCTV 기준으로 바뀐다");
    assert.match(ui.find(".cctv-photo-image").src,/east.jpg$/);
    oldImage.dispatchEvent(new ui.w.Event("error"));
    assert.equal(ui.find(".cctv-photo-message").textContent,"사진을 불러오는 중입니다.");
    assert.equal(changed.length,5);
    ui.find('[data-photo-step="1"]').click();
    assert.equal(changed.length,6,"같은 CCTV의 다음 사진도 한 번 통지한다");
    assert.equal(changed.at(-1),records[1]);
    assert.match(ui.find(".cctv-photo-image").src,/west.jpg$/);
    select.value="0";select.dispatchEvent(new ui.w.Event("change"));
    assert.equal(changed.length,7,"드롭다운도 같은 CCTV 안에서 한 번 통지한다");
    assert.match(ui.find(".cctv-photo-image").src,/east.jpg$/);
    ui.open("missing");
    assert.equal(changed.at(-1),records[2],"설치 좌표 결측도 이전 CCTV로 대신하지 않는다");
    assert.equal(ui.find(".cctv-photo-site-location").textContent,"좌표 미제공");
    assert.equal(ui.find(".cctv-photo-count").textContent,"사진 1 / 1");
    assert.ok([...ui.find("dialog").querySelectorAll("[data-photo-step]")].every(button=>!button.hidden),"1장뿐인 CCTV도 다른 CCTV에 사진이 있으면 넘김 화살표를 보인다");
    ui.open(siteB);
    assert.equal(ui.find(".cctv-photo-count").textContent,"사진 1 / 2");
    assert.equal(changed.length,9,"마커에서 다시 열 때도 현재 그룹을 통지한다");
    ui.find(".cctv-photo-close").click();
    assert.equal(closed.at(-1),records[1]);
    assert.equal(changed.length,9);
  });
}

test("왼쪽 위 ← 는 목록 창 동작을 넣은 화면에서만 보이고 누르면 그 동작을 실행한다",t=>{
  const ui=setup(t);
  ui.open();
  const back=ui.find(".cctv-photo-back");
  assert.equal(back.hidden,true);
  assert.equal(back.getAttribute("aria-label"),"목록으로 돌아가기");
  let calls=0;
  ui.viewer.setBackAction(()=>{calls++;});
  assert.equal(back.hidden,false);
  back.click();
  assert.equal(calls,1);
  assert.equal(ui.find("dialog").open,true,"← 자체는 사진창을 닫지 않는다. 닫을지는 넣은 동작이 정한다");
  const controls=[...ui.find("dialog").querySelectorAll("button:not([disabled])")].filter(c=>!c.closest("[hidden]"));
  assert.equal(controls[0],back,"보일 때는 탭 순서의 첫 조작이다");
  assert.equal(controls[1],ui.find(".cctv-photo-info-toggle"));
  assert.equal(controls[2],ui.find(".cctv-photo-close"),"닫기는 오른쪽 끝이라 정보 버튼 다음이다");
  ui.viewer.setBackAction(null);
  assert.equal(back.hidden,true);
  back.click();
  assert.equal(calls,1,"숨긴 뒤에는 이전 동작을 실행하지 않는다");
});

test("CCTV 이동 동작을 넣으면 ←/→ 키는 사진 대신 CCTV를 옮기고 안내 문구도 바뀐다",t=>{
  const ui=setup(t);
  ui.open();
  const note=ui.find(".cctv-photo-keys-note"),toggle=ui.find(".cctv-photo-info-toggle");
  assert.match(note.textContent,/← \/ → 키로 사진 넘기기/);
  const before=ui.viewer.getSelection().photo.url;
  const steps=[];
  ui.viewer.setCameraNavigation(delta=>steps.push(delta));
  assert.match(note.textContent,/이전·다음 CCTV/);
  toggle.focus();
  for(const [key,delta] of [["ArrowRight",1],["ArrowLeft",-1]]){
    const event=new ui.w.KeyboardEvent("keydown",{key,bubbles:true,cancelable:true});
    toggle.dispatchEvent(event);
    assert.equal(event.defaultPrevented,true);
    assert.equal(steps.at(-1),delta);
  }
  assert.equal(ui.viewer.getSelection().photo.url,before,"CCTV 이동이 있으면 키로 같은 지점의 사진을 넘기지 않는다");
  ui.find('[data-photo-step="1"]').click();
  assert.notEqual(ui.viewer.getSelection().photo.url,before,"화면의 › 버튼은 그대로 사진을 넘긴다");
  ui.viewer.setCameraNavigation(null);
  assert.match(note.textContent,/사진 넘기기$/);
  const url=ui.viewer.getSelection().photo.url;
  toggle.dispatchEvent(new ui.w.KeyboardEvent("keydown",{key:"ArrowRight",bubbles:true,cancelable:true}));
  assert.notEqual(ui.viewer.getSelection().photo.url,url,"동작을 빼면 키가 다시 사진을 넘긴다");
  assert.equal(steps.length,2);
});

test("공유 simulation 사진의 SegFormer 보기는 서버 저장 분할 결과를 조회하고 로컬 근거 API를 부르지 않는다",async t=>{
  const records=sharedPhotoRecords(),asked=[];
  records[0].photos[0].dataset="simulation";
  t.mock.method(globalThis,"fetch",url=>{throw new Error(`unexpected fetch ${url}`);});
  const ui=setup(t,{records,analysis:true,management:{onSave:async()=>({ok:true}),
    resolvePhotoSource:async()=>({url:"blob:http://localhost:8000/seg-source"}),
    loadSegmentation:async photo=>{asked.push(photo.photoId);throw new Error("이 사진의 SegFormer 결과가 저장되어 있지 않습니다.");}}});
  ui.open();await flushPhotoSource();ui.imageEvent("load");
  const caption=ui.find(".photo-evidence-caption");
  assert.equal(caption.classList.contains("is-verdict"),true,"원본 보기에는 nav의 AI 폭 판정 표시를 유지한다");
  ui.find('[data-evidence="segformer"]').click();await flushPhotoSource();await flushPhotoSource();
  assert.deepEqual(asked,[records[0].photos[0].photoId]);
  assert.match(caption.textContent,/분석 표시 불가: 이 사진의 SegFormer 결과가 저장되어 있지 않습니다/);
  assert.equal(caption.classList.contains("is-verdict"),false,"분석 조회·오류 안내에 원본의 통행 판정색을 남기지 않는다");
  assert.equal(caption.dataset.verdict,undefined);
  assert.equal(ui.find(".cctv-photo-image").src,"blob:http://localhost:8000/seg-source");
  ui.find('[data-evidence="original"]').click();await flushPhotoSource();
  assert.equal(caption.classList.contains("is-verdict"),true);
  assert.match(caption.textContent,/^AI 폭 판정 · 미상$/);
  assert.equal(asked.length,1,"원본 복귀는 서버 분석을 새로 조회하지 않는다");
});
