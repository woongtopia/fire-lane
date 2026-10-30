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
import { mountLoginStatus, mountTokenForm } from "./api-client.js";
import { widthEdgePolicy, widthOriginalText } from "./road-assessment/width-policy.js";
import { initPanelResize } from "./ui/panel-resize.js";
import { initPanelCollapse } from "./ui/panel-collapse.js";
import { createCapturePanel } from "./ui/capture-panel.js";

// 좌측 패널 오른쪽 가장자리를 끌어 너비를 바꾼다(2026-10-28 사용자 요청). 지도·사진창 초기화와 무관하다.
initPanelResize();
// 패널 오른쪽 경계의 탭으로 패널을 옆으로 접고 펼친다. 손잡이 뒤에 붙으므로 너비 조절 다음에 부른다.
initPanelCollapse();

const nearbyCctvs = () => ({cctvFeatures:S.DATA.cctv?.features,
  radiusM:CONFIG.markers.find(spec => spec.data === "cctv")?.cover?.radius});
let capture=null;
const sharedPhotoApi = {...cctvPhotoAccess,
  loadSource:photo=>photo?.example ? capture?.loadSource(photo) : cctvPhotoAccess.loadSource(photo),
};
const manualReview = createPhotoReview({photoStore:roadWidths,getFeatures:() => S.DATA.segRaw || [],fetchImpl:sharedPhotoApi.fetchEvidence,
  describeOriginal:(_roadId,vehicle,feature)=>{
    if(!feature)return "AI 원본: 확인할 결과 없음";
    const original=widthEdgePolicy(vehicle?.width,{photoStore:roadWidths,vehicleProfileId:vehicle?.id})
      (feature.properties,{meters:feature.properties.length_m ?? 0}).properties;
    return widthOriginalText(original);
  }});
// autoFocus:false — CCTV 클릭·←/→ 사진 전환에도 보던 지도 화면을 유지한다(2026-10-28 사용자 요청, DECISIONS §363).
// 선택 CCTV·연결 도로 강조는 그대로 하고 위치 이동(flyTo)만 하지 않는다.
const photos = createCctvPhotoSupport({analysis:true,autoFocus:false,focusMode:"location",review:manualReview,getCctvIconUrl,
  sharedApi:sharedPhotoApi,onAnalysisChange:event=>{roadWidths.noteAnalysis?.(event);void roadWidths.refreshShared({once:true});},
  // 새로고침 뒤에도 도로의 현재 게시 결과 ID로 저장된 분석 근거를 찾는다(DECISIONS §385).
  getPublishedResultId:roadId=>roadWidths.get?.(roadId)?.road?.road_status?.analysis_result_id ?? null,
  getNearbyRoads:() => ({features:S.DATA.segRaw,radiusM:nearbyCctvs().radiusM})});
// 게시 결과와 일치하는 완료 사진을 먼저 반영하고 같은 실행 흐름에서 도로색·경로를 갱신한다.
roadWidths.setAnalysisPublisher?.(event=>photos.applyAnalysis(event));
let pollingAllowed=true;
const captureOwnsPolling=()=>capture?.ownsRoadPolling?.() ?? Boolean(capture?.getState()?.contextId);
const onEndpointsChange=({from,to})=>{
  pollingAllowed=Boolean(from && to);
  sharedPhotoApi.cancelAnalyses?.();
  roadWidths.pauseShared?.({clearPending:true});
  void capture?.updateDestination(to);
  if(pollingAllowed && !captureOwnsPolling())void roadWidths.resumeShared?.();
};
let assessment = null, routing = null;
await startMap({
  initOD:() => { routing = initOD({routeOptions:() => assessment?.options() || {},onEndpointsChange,
    routePhotos:context => createRoutePhotos({...context,photos,
      getNearbyCctvs:nearbyCctvs,getCctvIconUrl}),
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
capture=createCapturePanel({host:document.getElementById("od"),photos,roadWidths,access:sharedPhotoApi,
  getCctvs:()=>S.DATA.cctv?.features || [],
  distance:(a,b)=>new maplibregl.LngLat(...a).distanceTo(new maplibregl.LngLat(...b)),
  getVehicleProfileId:()=>assessment ? assessment.captureVehicleProfileId() : roadWidths.getVehicleSelection?.().id,
  setDestination:point=>routing?.setDestination(point)});
const unsubscribeSharedPhotos=roadWidths.subscribe?.(()=>void photos.refreshSharedPhotos?.({reset:false}));
if(sharedPhotoApi.connection)void sharedPhotoApi.connection().then(settings=>{
  if(settings.mode==="shared" && !settings.serverSession){
    const host=document.getElementById("veh");
    if(host){
      const connection=document.createElement("section");connection.setAttribute("aria-label","공통 사진 API 연결");
      host.after(connection);
      // 팀 사이트는 로그인 세션을 쓰므로 토큰 칸 대신 로그인 표시·데이터셋·로그아웃만 둔다(DECISIONS §389).
      const mount=settings.login ? mountLoginStatus : mountTokenForm;
      mount(connection,{account:settings.account,onChange:()=>{
        sharedPhotoApi.reset();void photos.refreshSharedPhotos();void roadWidths.refreshShared({reset:true});
        void capture?.refreshConnection();
      }});
    }
  }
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
  if(event.persisted){void capture?.resume();if(pollingAllowed && !captureOwnsPolling())void roadWidths.resumeShared?.();}
};
window.addEventListener("pagehide", onPageHide);
window.addEventListener("pageshow", onPageShow);
S.map.on("remove", () => {
  unsubscribeSharedPhotos?.();
  unsubscribeEvidenceButton();
  evidenceButton?.removeEventListener("click",openEvidence);
  sharedPhotoApi.cancelAnalyses?.();
  capture?.destroy();
  roadWidths.stop();
  manualReview.destroy();
  window.removeEventListener("pagehide", onPageHide);
  window.removeEventListener("pageshow", onPageShow);
});
void roadWidths.start();
