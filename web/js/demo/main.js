/* 발표용 진입점. 일반 GIS는 이 모듈과 demo.css를 읽지 않는다. */
import { startMap } from "../app.js";
import { initOD } from "../ui/od.js";
import { createDemoRouteView } from "./controller.js";
import { S } from "../state.js";
import { roadWidths, stopRoadWidthsOnPageHide } from "./road-widths.js";
import { createCctvPhotoSupport } from "../ui/cctv-photo-support.js";

const photos = createCctvPhotoSupport();

await startMap({
  initOD:() => initOD({routeView:ctx => createDemoRouteView(ctx,{widthDemo:true,aiWidths:true})}),
  onMarkerClick:photos.onMarkerClick,
});
photos.attachToMap(S.map);
window.addEventListener("pagehide", stopRoadWidthsOnPageHide);
S.map.on("remove", () => {
  roadWidths.stop();
  window.removeEventListener("pagehide", stopRoadWidthsOnPageHide);
});
// 지도를 먼저 표시하고 등록 사진은 백엔드에서 한 번만 분석한다.
void roadWidths.start();
