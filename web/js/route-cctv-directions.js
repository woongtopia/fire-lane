import {evidenceRoadId} from "./apartment-candidates.js";
import {clipRoadsToCctvRadius} from "./ui/cctv-road-coverage.js";
import {CAPTURE_RADIUS_M} from "./ui/destination-capture.js";

// 3D road-directions.js가 방향 ID에 넣는 북·동·남·서.
const axes = {north:[0,1], east:[1,0], south:[0,-1], west:[-1,0]};
const bearings = Object.values(axes);
const coordinate = xy => Array.isArray(xy) && xy.length === 2 && xy.every(Number.isFinite)
  && Math.abs(xy[0]) <= 180 && Math.abs(xy[1]) <= 90;

function captureAxis(item, siteId, sourceIndex, roadId) {
  if (!Number.isSafeInteger(sourceIndex) || sourceIndex < 0 || item.camera_id !== siteId
      || item.road_segment_id !== roadId || typeof item.direction_id !== "string") return null;
  const parts = item.direction_id.split(":");
  // 공공 카메라는 기존 원천 순번, 팀 추가 카메라는 대장의 안정 ID로 3D 방향을 만든다.
  const sameCamera = parts[0] === `gis-cctv-site-${sourceIndex}`
    || (/^CCTV-[a-f0-9]{32}$/.test(siteId) && parts[0] === siteId);
  // 중복 방위의 :branch-a/b는 방위명만으로 두 가지를 구별할 수 없다.
  if (parts.length !== 3 || !sameCamera
      || parts[1] !== roadId || parts[1] === "cardinal" || !Object.hasOwn(axes, parts[2])) return null;
  return axes[parts[2]];
}

// 어느 도로를 찍는지는 대장·촬영 항목에서 먼저 확인한다. 그 도로 중 출동 경로가 지나는
// 선분을 방위의 앞쪽으로 자른다. 방위 이름을 렌즈 화각이나 유효 촬영 거리로 쓰지 않는다.
function sectionInDirection(a, b, origins, [east, north]) {
  if (a[0] === b[0] && a[1] === b[1]) return false;
  let start = 0, end = 1;
  for (const origin of origins) {
    const longitudeScale = Math.cos(origin[1] * Math.PI / 180);
    const ax = (a[0] - origin[0]) * longitudeScale, ay = a[1] - origin[1];
    const bx = (b[0] - origin[0]) * longitudeScale, by = b[1] - origin[1];
    const first = east * ax + north * ay, last = east * bx + north * by;
    if (first <= 0 && last <= 0) return false;
    if (first <= 0) start = Math.max(start, first / (first - last));
    if (last <= 0) end = Math.min(end, first / (first - last));
  }
  return start < end;
}

// wholeRoute는 도착지 반경으로 자르지 않고 경로 전체를 대조한다(노랑 구간 판단 창, DECISIONS §433).
export function createRouteDirectionMatcher(route, destination, {wholeRoute = false} = {}) {
  const roads = new Map();
  if (route?.ok && (wholeRoute || coordinate(destination))) {
    const lines = wholeRoute
      ? (route.features || []).filter(feature => feature?.geometry?.type === "LineString"
        && Array.isArray(feature.geometry.coordinates) && feature.geometry.coordinates.length > 1
        && feature.geometry.coordinates.every(coordinate))
      : clipRoadsToCctvRadius(route.features, destination, CAPTURE_RADIUS_M).features;
    for (const feature of lines) {
      const roadId = evidenceRoadId(route, feature.properties);
      if (typeof roadId !== "string" || !roadId) continue;
      if (!roads.has(roadId)) roads.set(roadId, []);
      roads.get(roadId).push(feature.geometry.coordinates);
    }
  }
  return ({siteId, siteCoordinates, sourceFeatureIndex, roadId, photo, virtualCamera, captureItem = photo?.captureItem}) => {
    if (!siteId || !roads.has(roadId) || !coordinate(siteCoordinates)
        || (photo?.siteId && photo.siteId !== siteId) || (photo?.roadId && photo.roadId !== roadId)) return false;
    let axis;
    if(virtualCamera){
      if(virtualCamera.camera_id!==siteId || virtualCamera.road_segment_id!==roadId ||
        !Number.isFinite(virtualCamera.heading_deg) || virtualCamera.heading_deg<0 || virtualCamera.heading_deg>=360)return false;
      const radians=virtualCamera.heading_deg*Math.PI/180;
      axis=bearings[virtualCamera.heading_deg/90] ?? [Math.sin(radians),Math.cos(radians)];
    } else if (captureItem) axis = captureAxis(captureItem, siteId, sourceFeatureIndex, roadId);
    else {
      if (!photo || photo.dataset === "simulation" || !Number.isFinite(photo.viewBearingDeg)
          || photo.viewBearingDeg < 0 || photo.viewBearingDeg >= 360
          || typeof photo.viewBearingBasis !== "string" || !photo.viewBearingBasis.trim()
          // 로컬 등록 사진은 원본 참조 없이도 자기 파일에 기록한 방향을 쓴다. 어느 쪽이든 방향을 기록한 파일과 현재 파일이 같아야 한다.
          || (photo.shared && ((!photo.sourcePhotoRef && !photo.local) || !/^[a-f0-9]{64}$/.test(photo.sha256 ?? "")
            || photo.sha256 !== photo.viewBearingSha256))) return false;
      const radians = photo.viewBearingDeg * Math.PI / 180;
      axis = bearings[photo.viewBearingDeg / 90] ?? [Math.sin(radians), Math.cos(radians)];
    }
    if (!axis) return false;
    const origins = [siteCoordinates];
    if (!captureItem && photo?.captureCoordinates != null) {
      if (!coordinate(photo.captureCoordinates)) return false;
      origins.push(photo.captureCoordinates);
    }
    // GPS와 설치 좌표는 별개다. 두 위치에서 모두 확인되는 동일한 실제 경로 선분만 쓴다.
    return roads.get(roadId).some(line => line.slice(1).some((end, i) => sectionInDirection(line[i], end, origins, axis)));
  };
}
