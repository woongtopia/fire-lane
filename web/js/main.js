/* 기본 GIS 진입점. */
import { startMap } from "./app.js";
import { createCctvPhotoSupport } from "./ui/cctv-photo-support.js";
import { S } from "./state.js";
import { CONFIG } from "./config-access.js";
import { initOD } from "./ui/od.js";
import { createRoutePhotos } from "./ui/route-photos.js";
import { createRouteReview } from "./ui/route-review.js";
import { getCctvIconUrl } from "./icons/cctv.js";
import { roadWidths, stopRoadWidthsOnPageHide } from "./demo/road-widths.js";
import { createPhotoReview } from "./demo/photo-review.js";
import { createMapAssessment } from "./ui/map-assessment.js";
import { cctvPhotoAccess } from "./ui/cctv-photo-access.js";
import { mountLoginStatus, mountPublicDataset, mountTokenForm } from "./api-client.js";
import { widthEdgePolicy, widthOriginalText, widthPassabilityText } from "./road-assessment/width-policy.js";
import { initPanelResize } from "./ui/panel-resize.js";
import { initPanelCollapse } from "./ui/panel-collapse.js";
import { createCapturePanel } from "./ui/capture-panel.js";
import { setDispatchMode, setDispatchHandler, setDispatchSituation } from "./ui/toggles.js";
import { setDispatchScope } from "./layers/dispatch-scope.js";
import { createPhotoWindow } from "./ui/photo-window.js";

// 좌측 패널 오른쪽 가장자리를 끌어 너비를 바꾼다(2026-10-28 사용자 요청). 지도·사진창 초기화와 무관하다.
initPanelResize();
// 패널 오른쪽 경계의 탭으로 패널을 옆으로 접고 펼친다. 손잡이 뒤에 붙으므로 너비 조절 다음에 부른다.
initPanelCollapse();

const nearbyCctvs = () => ({cctvFeatures:S.DATA.cctv?.features,
  radiusM:CONFIG.markers.find(spec => spec.data === "cctv")?.cover?.radius});

const cctvDistance = (a,b) =>
  new maplibregl.LngLat(...a).distanceTo(
    new maplibregl.LngLat(...b)
  );

let capture=null;
const sharedPhotoApi = {...cctvPhotoAccess,
  loadSource:photo=>photo?.example ? capture?.loadSource(photo) : cctvPhotoAccess.loadSource(photo),
};
const manualReview = createPhotoReview({photoStore:roadWidths,getFeatures:() => S.DATA.segRaw || [],fetchImpl:sharedPhotoApi.fetchEvidence,
  describeOriginal:(_roadId,vehicle,feature)=>{
    if(!feature)return "AI 원본: 확인할 결과 없음";
    const original=widthEdgePolicy(vehicle?.width,{photoStore:roadWidths,
      vehicleProfileId:roadWidths.getVehicleSelection().id,sharedWidthComparison:true})
      (feature.properties,{meters:feature.properties.length_m ?? 0}).properties;
    // 사진창에도 판정의 출처를 넘겨 도면 비교를 AI 분석 결과로 표시하지 않는다.
    return {text:widthOriginalText(original),passability:widthPassabilityText(original.demo_verdict),
      verdict:original.demo_verdict || "unknown",source:original.demo_width_source};
  }});
// autoFocus:false — CCTV 클릭·←/→ 사진 전환에도 보던 지도 화면을 유지한다(2026-10-28 사용자 요청, DECISIONS §363).
// 선택 CCTV·연결 도로 강조는 그대로 하고 위치 이동(flyTo)만 하지 않는다.
/* 상황 상태(2026-10-30 사용자 결정, DECISIONS §390). 출동 버튼은 화면 모드 토글이 아니라 '이번 상황이 진행 중인가'의 스위치다.
   - idle   : 출발지·도착지 중 하나가 비어 있다. 자동 갱신은 종전처럼 돌고 버튼은 누를 수 없다.
   - active : 두 장소가 정해지면 자동으로 들어간다. 출동 모드 표시 + 사진·도로 상태 자동 갱신.
   - ended  : 관제팀이 버튼을 눌러 종료했다. 새 요청·자동 갱신·늦은 응답 반영을 멈추고 마지막 사진·경로·판단은 남긴다.
   simulation(촬영 반복)과 real(게시 사진·도로 상태 조회) 모두 이 한 상태를 따른다. 장소가 바뀌면 새 신고로 보고 다시 active 가 된다. */
const situation={state:"idle",key:null};
const situationEnded=()=>situation.state==="ended";
// CCTV 사진창은 지도를 가리지 않도록 별도 브라우저 창에 띄운다(2026-10-30 사용자 요청). 팝업을 막으면 본 화면 안에 띄운다.
const photoWindow = createPhotoWindow();
const photos = createCctvPhotoSupport({analysis:true,autoFocus:false,focusMode:"location",review:manualReview,getCctvIconUrl,photoWindow,
  sharedApi:sharedPhotoApi,onAnalysisChange:event=>{roadWidths.noteAnalysis?.(event);
    // once 조회는 일시정지를 지나치므로 종료 상태에서는 부르지 않는다.
    if(!situationEnded())void roadWidths.refreshShared({once:true});},
  // 새로고침 뒤에도 저장 근거를 찾되 simulation의 회차 밖 도로색 차단과 분리한다(DECISIONS §395·§397).
  getPublishedResultId:roadId=>roadWidths.getPublishedResultId?.(roadId) ?? null,
  getNearbyRoads:() => ({features:S.DATA.segRaw,radiusM:nearbyCctvs().radiusM})});
// 게시 결과와 일치하는 완료 사진을 먼저 반영하고 같은 실행 흐름에서 도로색·경로를 갱신한다.
roadWidths.setAnalysisPublisher?.(event=>photos.applyAnalysis(event));
let pollingAllowed=true;
const captureOwnsPolling=()=>capture?.ownsRoadPolling?.() ?? Boolean(capture?.getState()?.contextId);
const endpointsKey=(from,to)=>from && to ? JSON.stringify([from.c,from.roadC ?? null,to.c,to.roadC ?? null]) : null;
let situationDestination=null; // 현재 상황의 도착지 [lon,lat]. 출동 중 CCTV·소화전 표시 범위(150m)의 중심이다.
function enterSituation(state){
  situation.state=state;
  setDispatchMode(state==="active");
  setDispatchSituation(state);
  // 출동 중에만 도착지 주변 150m 안의 CCTV·소화전을 보인다(2026-10-30 사용자 요청). 종료·대기에서는 전체로 되돌린다.
  setDispatchScope(state==="active" ? situationDestination : null);
}
/* 상황 종료. 촬영 반복·접수 회차 취소(simulation), 도로 상태 조회 중단(real·simulation), 브라우저 분석 조회 취소,
   사진 목록의 늦은 응답 차단. 사진·도로 근거·경로·판단은 지우지 않으며 종료 뒤 한 번 더 조회하지도 않는다. */
function endSituation(){
  if(situation.state!=="active")return;
  enterSituation("ended");
  sharedPhotoApi.cancelAnalyses?.();
  roadWidths.pauseShared?.({clearPending:true});
  photos.holdShared?.();
  void capture?.endSituation();
}
/* 관제 재개(같은 출발·도착·차량). simulation 은 같은 문맥으로 새 회차를 접수하고 real 은 조회를 다시 시작한다.
   종료 당시 사진은 새 사진이 올 때까지 그대로 보이며 새로 확인된 결과처럼 표시하지 않는다. */
function resumeSituation(){
  if(situation.state!=="ended")return;
  enterSituation("active");
  photos.releaseShared?.();
  void capture?.openSituation();
  if(pollingAllowed && !captureOwnsPolling())void roadWidths.resumeShared?.();
}
const onEndpointsChange=({from,to})=>{
  pollingAllowed=Boolean(from && to);
  const key=endpointsKey(from,to);
  // 종료한 상황의 장소가 그대로면 다시 켜지 않는다(복원·재지정으로 같은 값이 다시 올 때).
  if(situationEnded() && key && key===situation.key)return;
  sharedPhotoApi.cancelAnalyses?.();
  roadWidths.pauseShared?.({clearPending:true});
  situation.key=key;
  situationDestination=key ? [...to.c] : null;
  if(key){
    // 두 장소가 모두 정해졌다 — 새 신고. 종료 상태였어도 새 장소면 다시 시작한다.
    if(situation.state!=="active"){photos.releaseShared?.();enterSituation("active");}
    else setDispatchScope(situationDestination); // 출동 중 도착지만 바뀐 경우 표시 범위를 옮긴다.
    void capture?.openSituation({update:false});
  } else if(situation.state!=="idle"){
    enterSituation("idle");
    void capture?.openSituation({update:false});
  }
  void capture?.updateDestination(to);
  if(pollingAllowed && !captureOwnsPolling())void roadWidths.resumeShared?.();
};
setDispatchHandler(()=>{
  if(situation.state==="active")endSituation();
  else if(situation.state==="ended")resumeSituation();
  // idle: 출발지·도착지를 정하면 자동으로 시작한다. 버튼으로는 켜지 않는다.
});
setDispatchSituation("idle");
let assessment = null, routing = null;
await startMap({
  initOD:() => { routing = initOD({routeOptions:() => assessment?.options() || {},onEndpointsChange,
    routePhotos:context => createRoutePhotos({
      ...context,
      photos,
      getNearbyCctvs:nearbyCctvs,
      getCctvIconUrl,
      distance:cctvDistance,
    }),
    // 선택 경로의 노랑 구간 사진을 모아 보고 판단하는 창. 저장 뒤 재계산은 assessment의 판단 구독이 맡는다.
    routeReview:context => createRouteReview({...context,photos,review:manualReview,
      resolvePhotoSource:photos.resolvePhotoSource ?? null})}); },
  onMapReady:() => {
    assessment = createMapAssessment({photoStore:roadWidths,manualReview,
      onRouteChange:() => {routing?.refresh({frame:false});void capture?.refreshVehicle();}});
    assessment.refresh();
  },
  onMarkerClick:photos.onMarkerClick,
});
photos.attachToMap(S.map);
// 최초 연결과 촬영 패널의 재연결이 같은 선택란을 사용한다.
let connectionPanel=null,connectionClosed=false,connectionRevision=0;
function mountPhotoConnection(settings){
  if(connectionClosed || connectionPanel || settings.mode!=="shared" || settings.serverSession)return;
  const host=document.getElementById("veh");if(!host)return;
  connectionPanel=document.createElement("section");connectionPanel.setAttribute("aria-label","공통 사진 API 연결");
  host.after(connectionPanel);
  // 공개 시연은 데이터셋만, 보호 사이트는 로그인 표시, 직접 연결은 토큰 입력을 제공한다.
  const mount=settings.publicAccess ? mountPublicDataset : settings.login ? mountLoginStatus : mountTokenForm;
  mount(connectionPanel,{account:settings.account,access:settings.publicAccess,onChange:async()=>{
    const revision=++connectionRevision;
    sharedPhotoApi.reset();void photos.refreshSharedPhotos();void roadWidths.refreshShared({reset:true});
    await capture?.refreshConnection();
    // real로 돌아오면 조회를 재개하되, 연결을 기다리는 동안 누른 촬영 끝내기는 유지한다.
    if(revision===connectionRevision && !connectionClosed && !situationEnded() && !capture?.isStopped?.()
      && pollingAllowed && !captureOwnsPolling())
      void roadWidths.resumeShared?.();
  }});
}
capture=createCapturePanel({host:document.getElementById("od"),photos,roadWidths,access:sharedPhotoApi,
  getCctvs:()=>S.DATA.cctv?.features || [],
  distance:cctvDistance,
  getVehicleProfileId:()=>assessment ? assessment.captureVehicleProfileId() : roadWidths.getVehicleSelection?.().id,
  setDestination:point=>routing?.setDestination(point),onConnection:mountPhotoConnection});
// 종료한 상황에서는 도로 상태 알림이 와도 사진 목록을 자동으로 다시 읽지 않는다.
const unsubscribeSharedPhotos=roadWidths.subscribe?.(()=>{if(!situationEnded())void photos.refreshSharedPhotos?.({reset:false});});
if(sharedPhotoApi.connection)void sharedPhotoApi.connection().then(settings=>{
  mountPhotoConnection(settings);
  return photos.ready.then(()=>photos.refreshSharedPhotos());
}).catch(()=>{}); // 사진창·폭 상태가 연결 실패를 표시하며 지도 부팅은 계속한다.
const evidenceButton=document.getElementById("photo-analysis");
const updateEvidenceButton=()=>{
  if(evidenceButton)evidenceButton.disabled=!photos.getCatalog().groups.some(group=>group.photos?.length);
};
const openEvidence=()=>{
  const first=photos.getCatalog().groups.find(group=>group.photos?.length);
  if(first) photos.openSite(first.siteId);
};
const unsubscribeEvidenceButton=photos.subscribeCatalog(updateEvidenceButton);
updateEvidenceButton();
void photos.ready.then(updateEvidenceButton);
evidenceButton?.addEventListener("click",openEvidence);

const onPageHide=event=>{
  capture?.pause();
  sharedPhotoApi.cancelAnalyses?.();
  roadWidths.pauseShared?.();
  stopRoadWidthsOnPageHide(event);
};
const onPageShow=event=>{
  if(!event.persisted)return;
  // 페이지 일시 중단만 푼다. 패널의 ended 검사가 종료 상태와 마지막 근거를 유지한다.
  void capture?.resume();
  if(!situationEnded() && pollingAllowed && !captureOwnsPolling())void roadWidths.resumeShared?.();
};
window.addEventListener("pagehide", onPageHide);
window.addEventListener("pageshow", onPageShow);
S.map.on("remove", () => {
  connectionClosed=true;connectionPanel?.remove();connectionPanel=null;
  unsubscribeSharedPhotos?.();
  unsubscribeEvidenceButton();
  evidenceButton?.removeEventListener("click",openEvidence);
  sharedPhotoApi.cancelAnalyses?.();
  capture?.destroy();
  photoWindow.destroy();
  roadWidths.stop();
  manualReview.destroy();
  window.removeEventListener("pagehide", onPageHide);
  window.removeEventListener("pageshow", onPageShow);
});
void roadWidths.start();
