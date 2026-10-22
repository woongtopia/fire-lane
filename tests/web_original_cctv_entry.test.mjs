/* 기본 진입점의 실제 연결만 실행한다. 지도·목록 내부 동작은 각 모듈의 회귀 검사에 둔다. */
import assert from "node:assert/strict";
import {readFileSync} from "node:fs";
import test from "node:test";
import vm from "node:vm";

test("기본 지도는 방향·기울기를 유지하는 위치 이동과 현재 설치 자료·반경·도로·공통 CCTV 목록을 OD에 연결한다",async()=>{
  const source=readFileSync(new URL("../web/js/main.js",import.meta.url),"utf8")
    .replace(/^import .+;\r?$/gm,"");
  const S={DATA:{}},map={on(){}},events=[];
  const cameraFeatures=[{id:"actual-camera"}],roadFeatures=[{id:"actual-road"}];
  const segments={type:"FeatureCollection",features:roadFeatures};
  const context={onChange(){},onSelectionChange(){}};
  const routeList={summaryHTML:()=>"CCTV 목록"},getCctvIconUrl=()=>"same-map-icon";
  let supportOptions,routeOptions,attachedMap;
  const photos={onMarkerClick(){},attachToMap(value){events.push("attach");attachedMap=value;}};
  await vm.runInNewContext(`(async()=>{\n${source}\n})()`,{
    S,CONFIG:{markers:[{id:"m-cctv",data:"hydrants",cover:{radius:10}},
      {id:"camera-sites",data:"cctv",cover:{radius:37}}]},getCctvIconUrl,
    window:{addEventListener(){},removeEventListener(){}},
    roadWidths:{start(){},stop(){}},stopRoadWidthsOnPageHide(){},
    createPhotoReview(){return {destroy(){}};},
    createMapAssessment(){return {refresh(){},options(){return {};}};},
    createCctvPhotoSupport(options){events.push("support");supportOptions=options;return photos;},
    async startMap(options){
      events.push("map");S.map=map;S.DATA.cctv={features:cameraFeatures};S.DATA.segRaw=roadFeatures;
      assert.equal(options.onMarkerClick,photos.onMarkerClick);
      options.initOD();options.onMapReady({segments});
    },
    initOD(options){events.push("od");assert.equal(options.routePhotos(context),routeList);},
    createRoutePhotos(options){routeOptions=options;return routeList;},
    initRoiPhoto(){assert.fail("기본 GIS에서 제거한 사진 분석 화면을 초기화하면 안 된다");},
  });
  assert.equal(supportOptions.autoFocus,true,"기본 지도에서도 CCTV·사진 선택 시 설치 위치로 이동한다");
  assert.equal(supportOptions.focusMode,"location","기본 지도는 사진 방위 대신 현재 방향·기울기를 유지한다");
  assert.equal(supportOptions.getNearbyRoads().features,roadFeatures);
  assert.equal(supportOptions.getNearbyRoads().radiusM,37);
  assert.equal(routeOptions.photos,photos);
  assert.equal(routeOptions.getCctvIconUrl,getCctvIconUrl);
  assert.equal(routeOptions.onChange,context.onChange);
  assert.equal(routeOptions.onSelectionChange,context.onSelectionChange);
  assert.equal(routeOptions.getNearbyCctvs().cctvFeatures,cameraFeatures);
  assert.equal(routeOptions.getNearbyCctvs().radiusM,37);
  assert.equal(attachedMap,map);
  assert.deepEqual(events,["support","map","od","attach"]);
  const nextCameras=[{id:"updated-camera"}],nextRoads=[{id:"updated-road"}];
  S.DATA.cctv={features:nextCameras};S.DATA.segRaw=nextRoads;
  assert.equal(routeOptions.getNearbyCctvs().cctvFeatures,nextCameras);
  assert.equal(supportOptions.getNearbyRoads().features,nextRoads,"사진 없는 CCTV도 최신 도로 자료를 받는다");
});


test("데모 CCTV 후보 반경은 마커 ID와 무관하게 설치 자료의 선언을 따른다",()=>{
  const source=readFileSync(new URL("../web/js/demo/controller.js",import.meta.url),"utf8")
    .replace(/^import[\s\S]*?;\r?$/gm,"").replace(/^export /gm,"");
  const cameraFeatures=[{id:"actual-camera"}],cameraSpec={id:"camera-sites",data:"cctv",cover:{radius:37}};
  const CONFIG={markers:[{id:"m-cctv",data:"hydrants",cover:{radius:10}},cameraSpec]};
  let routeOptions;
  vm.runInNewContext(`${source}\ncreateDemoRouteView({refresh(){}},{photos:{},autoStart:false});`,{
    S:{DATA:{cctv:{features:cameraFeatures}},map:{on(){}}},CONFIG,roadWidths:{},
    initComparison(){},createRoutePhotos(options){routeOptions=options;return {};},
  });
  assert.equal(routeOptions.getNearbyCctvs().cctvFeatures,cameraFeatures);
  assert.equal(routeOptions.getNearbyCctvs().radiusM,37);
  cameraSpec.cover.radius=42;
  assert.equal(routeOptions.getNearbyCctvs().radiusM,42,"반경의 정본은 현재 마커 선언이다");
  CONFIG.markers=CONFIG.markers.filter(spec=>spec.data!=="cctv");
  assert.equal(routeOptions.getNearbyCctvs().radiusM,undefined,"선언이 없으면 다른 시설 반경을 대신 쓰지 않는다");
});
