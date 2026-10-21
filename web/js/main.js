/* 기본 GIS 진입점. 발표 화면은 demo/main.js에서 별도로 시작한다. */
import { startMap } from "./app.js";
import { initRoiPhoto } from "./ui/roi-photo.js";
import { createCctvPhotoSupport } from "./ui/cctv-photo-support.js";
import { S } from "./state.js";
import { CONFIG } from "./config-access.js";
import { initOD } from "./ui/od.js";
import { createRoutePhotos } from "./ui/route-photos.js";
import { getCctvIconUrl } from "./icons/cctv.js";

const nearbyCctvs = () => ({cctvFeatures:S.DATA.cctv?.features,
  radiusM:CONFIG.markers.find(spec => spec.data === "cctv")?.cover?.radius});
const photos = createCctvPhotoSupport({autoFocus:true,focusMode:"location",
  getNearbyRoads:() => ({features:S.DATA.segRaw,radiusM:nearbyCctvs().radiusM})});
await startMap({
  initOD:() => initOD({routePhotos:context => createRoutePhotos({...context,photos,
    getNearbyCctvs:nearbyCctvs,getCctvIconUrl})}),
  onMapReady: data => initRoiPhoto(data.segments),
  onMarkerClick:photos.onMarkerClick,
});
photos.attachToMap(S.map);
