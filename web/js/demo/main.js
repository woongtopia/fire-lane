/* 발표용 진입점. 일반 GIS는 이 모듈과 demo.css를 읽지 않는다. */
import { startMap } from "../app.js";
import { initOD } from "../ui/od.js";
import { createDemoRouteView } from "./controller.js";
import { S } from "../state.js";
import { roadWidths, stopRoadWidthsOnPageHide } from "./road-widths.js";
import { createCctvPhotoSupport } from "../ui/cctv-photo-support.js";
import { createPhotoReview } from "./photo-review.js";
import { getCctvIconUrl } from "../icons/cctv.js";

const manualReview = createPhotoReview({photoStore:roadWidths,getFeatures:()=>S.DATA.segRaw || []});
const photos = createCctvPhotoSupport({review:manualReview,analysis:true});

await startMap({
  apartmentCandidates:false,
  initOD:() => initOD({routeView:ctx => createDemoRouteView(ctx,{widthDemo:true,aiWidths:true,manualReview,photos,getCctvIconUrl})}),
  onMarkerClick:photos.onMarkerClick,
});
photos.attachToMap(S.map);
const evidenceButton=document.getElementById("demo-photo-analysis");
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
// 지도를 먼저 표시하고 등록 사진은 백엔드에서 한 번만 분석한다.
void roadWidths.start();
