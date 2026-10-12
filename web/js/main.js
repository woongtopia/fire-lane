/* 기본 GIS 진입점. 발표 화면은 demo/main.js에서 별도로 시작한다. */
import { startMap } from "./app.js";
import { initRoiPhoto } from "./ui/roi-photo.js";
import { createCctvPhotoSupport } from "./ui/cctv-photo-support.js";
import { S } from "./state.js";

const photos = createCctvPhotoSupport();
await startMap({
  onMapReady: data => initRoiPhoto(data.segments),
  onMarkerClick:photos.onMarkerClick,
});
photos.attachToMap(S.map);
