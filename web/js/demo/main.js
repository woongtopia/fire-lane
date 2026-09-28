/* 발표용 진입점. 일반 GIS는 이 모듈과 demo.css를 읽지 않는다. */
import { startMap } from "../app.js";
import { initOD } from "../ui/od.js";
import { initMiniMap } from "./minimap.js";
import { createDemoRouteView } from "./controller.js";

await startMap({
  initOD:() => initOD({routeView:ctx => createDemoRouteView(ctx,{widthDemo:true})}),
  initMiniMap,
});
