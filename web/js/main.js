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

const nearbyCctvs = () => ({cctvFeatures:S.DATA.cctv?.features,
  radiusM:CONFIG.markers.find(spec => spec.data === "cctv")?.cover?.radius});
const sharedPhotoApi = cctvPhotoAccess;
const manualReview = createPhotoReview({photoStore:roadWidths,getFeatures:() => S.DATA.segRaw || [],fetchImpl:sharedPhotoApi.fetchEvidence});
const photos = createCctvPhotoSupport({analysis:true,autoFocus:true,focusMode:"location",review:manualReview,getCctvIconUrl,
  sharedApi:sharedPhotoApi,onAnalysisChange:()=>void roadWidths.refreshShared(),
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
const evidenceButton=document.getElementById("photo-analysis");
void photos.ready.then(()=>{
  if(!evidenceButton) return;
  evidenceButton.disabled=!photos.getCatalog().groups.some(group=>group.photos?.length);
  evidenceButton.addEventListener("click",()=>{
    const first=photos.getCatalog().groups.find(group=>group.photos?.length);
    if(first) photos.openSite(first.siteId);
  });
});

window.addEventListener("pagehide", stopRoadWidthsOnPageHide);
S.map.on("remove", () => {
  roadWidths.stop();
  manualReview.destroy();
  window.removeEventListener("pagehide", stopRoadWidthsOnPageHide);
});
void roadWidths.start();
