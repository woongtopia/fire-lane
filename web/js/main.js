/* 기본 GIS 진입점. 발표 화면은 demo/main.js에서 별도로 시작한다. */
import { startMap } from "./app.js";
import { createCctvPhotoSupport } from "./ui/cctv-photo-support.js";
import { S } from "./state.js";
import { CONFIG } from "./config-access.js";
import { initOD } from "./ui/od.js";
import { createRoutePhotos } from "./ui/route-photos.js";
import { getCctvIconUrl } from "./icons/cctv.js";
import { roadWidths, stopRoadWidthsOnPageHide } from "./demo/road-widths.js";
import { createPhotoReview } from "./demo/photo-review.js";
import { createMapAssessment } from "./ui/map-assessment.js";

const nearbyCctvs = () => ({cctvFeatures:S.DATA.cctv?.features,
  radiusM:CONFIG.markers.find(spec => spec.data === "cctv")?.cover?.radius});
const manualReview = createPhotoReview({photoStore:roadWidths,getFeatures:() => S.DATA.segRaw || []});
const photos = createCctvPhotoSupport({analysis:true,autoFocus:true,focusMode:"location",review:manualReview,
  getNearbyRoads:() => ({features:S.DATA.segRaw,radiusM:nearbyCctvs().radiusM})});
let assessment = null, routing = null;
await startMap({
  initOD:() => { routing = initOD({routeOptions:() => assessment?.options() || {},
    routePhotos:context => createRoutePhotos({...context,photos,
      getNearbyCctvs:nearbyCctvs,getCctvIconUrl})}); },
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
