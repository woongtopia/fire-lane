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
import { createUploadedPhotoStore } from "./road-assessment/uploaded-photo-store.js";
import { createCctvAnalysis, createCctvAnalysisRouting } from "./ui/cctv-analysis.js";
import { createCctvAnalysisMap } from "./ui/cctv-analysis-map.js";

const nearbyCctvs = () => ({cctvFeatures:S.DATA.cctv?.features,
  radiusM:CONFIG.markers.find(spec => spec.data === "cctv")?.cover?.radius});
const photoStore = createUploadedPhotoStore({baseStore:roadWidths});
const manualReview = createPhotoReview({photoStore,getFeatures:() => S.DATA.segRaw || []});
const photos = createCctvPhotoSupport({analysis:true,autoFocus:true,focusMode:"location",review:manualReview,
  getNearbyRoads:() => ({features:S.DATA.segRaw,radiusM:nearbyCctvs().radiusM})});
const analysisRouting = createCctvAnalysisRouting(photos,photoStore);
let assessment = null, routing = null, cctvAnalysis = null, analysisMap = null;
await startMap({
  initOD:() => { routing = initOD({routeOptions:() => assessment?.options() || {},
    routePhotos:context => createRoutePhotos({...context,photos:analysisRouting.photos,
      getNearbyCctvs:nearbyCctvs,getCctvIconUrl})}); },
  onMapReady:() => {
    assessment = createMapAssessment({photoStore,manualReview,
      onRouteChange:() => analysisRouting.refresh(routing)});
    assessment.refresh();
    analysisMap = createCctvAnalysisMap({map:S.map,getFeatures:() => S.DATA.segRaw || [],
      isOdPicking:() => Boolean(S.od?.picking),
      onRoadPick:roadId => cctvAnalysis?.selectRoad(roadId,{reason:"지도에서 도로 위치를 눌러 직접 연결했습니다."}) ?? false,
      onPickCancel:() => cctvAnalysis?.cancelRoadPick()});
    cctvAnalysis = createCctvAnalysis({container:document.getElementById("cctv-analysis"),photos,photoStore,
      getFeatures:() => S.DATA.segRaw || [],getCctvs:() => S.DATA.cctv?.features || [],
      getCandidateRadius:() => nearbyCctvs().radiusM,
      onRoadSelection:selection => analysisMap.selectionChanged(selection),
      onPickRoad:active => analysisMap.setPicking(active)});
  },
  onMarkerClick:context => {
    // 출발·도착을 고르는 클릭은 기존 OD 처리에 맡긴다.
    if(S.od?.picking) return photos.onMarkerClick(context);
    if(context.spec?.data === "cctv"){
      cctvAnalysis?.cancelRoadPick();
      if(photos.locateSite(context.properties?.cctv_site_id)) return true;
    }
    if(analysisMap?.isPicking()) return true;
    return photos.onMarkerClick(context);
  },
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

const stopPhotosOnPageHide = event => stopRoadWidthsOnPageHide(event,photoStore);
window.addEventListener("pagehide", stopPhotosOnPageHide);
S.map.on("remove", () => {
  analysisMap?.destroy();
  cctvAnalysis?.destroy();
  photoStore.stop();
  manualReview.destroy();
  window.removeEventListener("pagehide", stopPhotosOnPageHide);
});
void photoStore.start();
