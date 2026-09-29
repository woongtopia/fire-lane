/* 기본 GIS 진입점. 발표 화면은 demo/main.js에서 별도로 시작한다. */
import { startMap } from "./app.js";
import { initRoiPhoto } from "./ui/roi-photo.js";
await startMap({onMapReady: data => initRoiPhoto(data.segments)});
