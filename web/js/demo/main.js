/* 발표용 진입점. 일반 GIS는 이 모듈과 demo.css를 읽지 않는다. */
import { startMap } from "../app.js";
import { initOD } from "../ui/od.js";
import { initMiniMap } from "./minimap.js";
import { createDemoRouteView } from "./controller.js";
import { S } from "../state.js";
import { roadWidths, stopRoadWidthsOnPageHide } from "./road-widths.js";
import { createCctvPhotoViewer } from "./cctv-photos.js";

// 검수한 공개용 사진과 지점 연결은 데모에서만 읽는다.
let groups = [];
try {
  const response = await fetch("./demo-photo-sites.json");
  if(!response.ok) throw new Error(`사진 목록 HTTP ${response.status}`);
  const manifest = await response.json();
  groups = manifest.groups;
} catch(error) {
  console.warn("데모 사진 목록을 읽지 못했습니다.", error);
}
const photos = createCctvPhotoViewer({groups});
photos.init();

await startMap({
  initOD:() => initOD({routeView:ctx => createDemoRouteView(ctx,{widthDemo:true,aiWidths:true})}),
  initMiniMap,
  onMarkerClick:context => {
    if(S.od?.picking) return true;
    return photos.open(context);
  },
});
window.addEventListener("pagehide", stopRoadWidthsOnPageHide);
S.map.on("remove", () => {
  photos.destroy();
  roadWidths.stop();
  window.removeEventListener("pagehide", stopRoadWidthsOnPageHide);
});
// 지도를 먼저 표시하고 등록 사진은 백엔드에서 한 번만 분석한다.
void roadWidths.start();
