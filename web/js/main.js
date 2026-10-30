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

const nearbyCctvs = () => ({cctvFeatures:S.DATA.cctv?.features,
  radiusM:CONFIG.markers.find(spec => spec.data === "cctv")?.cover?.radius});
const sharedPhotoApi = cctvPhotoAccess;
const manualReview = createPhotoReview({photoStore:roadWidths,getFeatures:() => S.DATA.segRaw || [],fetchImpl:sharedPhotoApi.fetchEvidence,
  describeOriginal:(_roadId,vehicle,feature)=>{
    if(!feature)return "AI 원본: 확인할 결과 없음";
    const original=widthEdgePolicy(vehicle?.width,{photoStore:roadWidths,vehicleProfileId:vehicle?.id})
      (feature.properties,{meters:feature.properties.length_m ?? 0}).properties;
    return widthOriginalText(original);
  }});
const photos = createCctvPhotoSupport({analysis:true,autoFocus:true,focusMode:"location",review:manualReview,getCctvIconUrl,
  sharedApi:sharedPhotoApi,onAnalysisChange:event=>{roadWidths.noteAnalysis?.(event);void roadWidths.refreshShared();},
  getNearbyRoads:() => ({features:S.DATA.segRaw,radiusM:nearbyCctvs().radiusM})});
let assessment = null, routing = null;
await startMap({
  initOD:() => { routing = initOD({routeOptions:() => assessment?.options() || {},
    routePhotos:context => createRoutePhotos({...context,photos,
      getNearbyCctvs:nearbyCctvs,getCctvIconUrl}),
    // 선택 경로의 노랑 구간 사진을 모아 보고 판단하는 창. 저장 뒤 재계산은 assessment의 판단 구독이 맡는다.
    routeReview:context => createRouteReview({...context,photos,review:manualReview,
      resolvePhotoSource:photos.resolvePhotoSource ?? null})}); },
  onMapReady:() => {
    assessment = createMapAssessment({photoStore:roadWidths,manualReview,
      onRouteChange:() => routing?.refresh({frame:false})});
    assessment.refresh();
  },
  onMarkerClick:photos.onMarkerClick,
});
photos.attachToMap(S.map);
const unsubscribeSharedPhotos=roadWidths.subscribe?.(()=>void photos.refreshSharedPhotos?.({reset:false}));
if(sharedPhotoApi.connection)void sharedPhotoApi.connection().then(settings=>{
  if(settings.mode==="shared" && !settings.serverSession){
    const host=document.getElementById("veh");
    if(host){
      const connection=document.createElement("section");connection.setAttribute("aria-label","공통 사진 API 연결");
      host.after(connection);
      // 팀 사이트는 로그인 세션을 쓰므로 토큰 칸 대신 로그인 표시·데이터셋·로그아웃만 둔다(DECISIONS §374).
      const mount=settings.login ? mountLoginStatus : mountTokenForm;
      mount(connection,{account:settings.account,onChange:()=>{
        sharedPhotoApi.reset();void photos.refreshSharedPhotos();void roadWidths.refreshShared({reset:true});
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

window.addEventListener("pagehide", stopRoadWidthsOnPageHide);
S.map.on("remove", () => {
  unsubscribeSharedPhotos?.();
  unsubscribeEvidenceButton();
  evidenceButton?.removeEventListener("click",openEvidence);
  roadWidths.stop();
  manualReview.destroy();
  window.removeEventListener("pagehide", stopRoadWidthsOnPageHide);
});
void roadWidths.start();
